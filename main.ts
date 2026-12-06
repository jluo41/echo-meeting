import {
	App,
	FileSystemAdapter,
	ItemView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	WorkspaceLeaf,
	addIcon,
	normalizePath,
	requestUrl,
	moment,
} from "obsidian";

const VIEW_TYPE_ECHO = "echo-meeting-panel";
const DEFAULT_ECHO_BIN = `${homedir()}/Desktop/EchoCapture/EchoCapture.app/Contents/MacOS/echo-capture`;
const ECHO_ICON = "echo-mic";
// Mic capsule + echo arcs on both sides (100x100, Lucide-style stroke).
const ECHO_ICON_SVG = `<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round">
<rect x="41" y="12" width="18" height="38" rx="9"/>
<path d="M30 44 a20 20 0 0 0 40 0"/>
<path d="M50 64 v16"/>
<path d="M38 84 h24"/>
<path d="M72 32 a16 16 0 0 1 0 22"/>
<path d="M83 24 a28 28 0 0 1 0 38"/>
<path d="M28 32 a16 16 0 0 0 0 22"/>
<path d="M17 24 a28 28 0 0 0 0 38"/>
</g>`;

type Phase = "idle" | "recording" | "transcribing" | "summarizing" | "done";
import { spawn } from "child_process";
import { homedir, tmpdir } from "os";
import { promises as fsp } from "fs";
import { join as pathJoin } from "path";
import * as SpeechSDK from "microsoft-cognitiveservices-speech-sdk";

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

type Mode = "batch" | "realtime";

interface EchoSettings {
	mode: Mode;
	noteFolder: string;
	audioFolder: string;
	filePrefix: string;
	/** Whole-file STT provider: openai (cloud, key from env.sh) or local server. */
	sttProvider: "openai" | "local";
	/** OpenAI model (provider=openai). Key from env.sh, never persisted here. */
	openaiModel: string;
	/** Path to env.sh that exports OPENAI_API_KEY; blank = <vault>/env.sh. */
	envPath: string;
	/** Local batch STT endpoint (whole-file, best quality = large-v3). */
	sttUrl: string;
	sttModel: string;
	/** Realtime streaming endpoint (WebSocket, turbo model server-side). */
	sttStreamUrl: string;
	/** Streaming model selector sent as the first WS message. */
	streamModel: string;
	/** Audio input device id to capture; blank = system default mic. */
	inputDeviceId: string;
	/** 2nd input (e.g. BlackHole) mixed with the mic; blank = mic only. */
	systemDeviceId: string;
	/** Use the EchoCapture helper (native system-audio tap) over WebSocket. */
	systemViaWs: boolean;
	systemWsUrl: string;
	/** Plugin auto-spawns/kills the EchoCapture helper (no terminal). */
	autoEchoCapture: boolean;
	echoCapturePath: string;
	/** Decide system-source automatically from the default output device. */
	autoByOutput: boolean;
	/** Use Azure speaker diarization (split each channel into S1/S2…). */
	diarize: boolean;
	/** After a realtime session, re-transcribe the full file via batch. */
	reTranscribe: boolean;
	/** Batch mode only: transcribe + summarize automatically on stop. */
	autoProcess: boolean;
	summaryModel: string;
	pythonPath: string;
	scriptPath: string;
	/** ffmpeg binary for the Azure batch transcode (webm→16k mono mp3); blank = auto-detect. */
	ffmpegPath: string;
}

const DEFAULT_SETTINGS: EchoSettings = {
	mode: "batch",
	noteFolder: "1-EVENT-SPACE/Meeting",
	audioFolder: "_WorkSpace/AssetStore/Recordings",
	filePrefix: "meeting",
	sttProvider: "local",
	openaiModel: "whisper-1",
	envPath: "",
	sttUrl: "",
	sttModel: "whisper-1",
	sttStreamUrl: "",
	streamModel: "azure-direct",
	inputDeviceId: "",
	systemDeviceId: "",
	systemViaWs: false,
	systemWsUrl: "ws://127.0.0.1:9123",
	autoEchoCapture: true,
	echoCapturePath: "",
	autoByOutput: true,
	diarize: true,
	reTranscribe: true,
	autoProcess: true,
	summaryModel: "opus",
	pythonPath: "",
	scriptPath: "",
	ffmpegPath: "",
};

const AUDIO_EMBED_RE = /!\[\[([^\]]+\.(?:webm|ogg|m4a|wav|mp3))\]\]/i;
const STREAM_SAMPLE_RATE = 16000;

function shQuote(s: string): string {
	return `'${s.replace(/'/g, "'\\''")}'`;
}

/** AudioWorklet: Float32 mic frames -> Int16 PCM posted to the main thread. */
const PCM_WORKLET = `
class EchoPCM extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      const out = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(out.buffer, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('echo-pcm', EchoPCM);
`;

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export default class EchoMeetingPlugin extends Plugin {
	settings!: EchoSettings;

	// recording (shared)
	private mediaStream: MediaStream | null = null;
	private recorder: MediaRecorder | null = null;
	private chunks: BlobPart[] = [];
	private startedAt = 0;
	private timerId: number | null = null;
	private statusEl: HTMLElement | null = null;
	private activeMode: Mode = "batch";

	// realtime streaming
	private audioCtx: AudioContext | null = null;
	private workletNode: AudioWorkletNode | null = null;
	private srcNode: MediaStreamAudioSourceNode | null = null;
	private ws: WebSocket | null = null;
	private finals: string[] = [];
	private partial = "";
	private lastRenderAt = 0;
	private liveNote: TFile | null = null;
	private liveAudioPath = "";
	private azureRecognizer: SpeechSDK.SpeechRecognizer | SpeechSDK.ConversationTranscriber | null =
		null;
	// 2nd Azure recognizer for EchoCapture system audio (the far end)
	private azureSysRecognizer:
		| SpeechSDK.SpeechRecognizer
		| SpeechSDK.ConversationTranscriber
		| null = null;
	private azureSysPush: SpeechSDK.PushAudioInputStream | null = null;
	private sysWs: WebSocket | null = null;
	private echoCaptureProc: ReturnType<typeof spawn> | null = null;
	private activeUseSystem = false;
	// dual-source mixing
	private micStream: MediaStream | null = null;
	private sysStream: MediaStream | null = null;
	private mixCtx: AudioContext | null = null;
	private azureCtx: AudioContext | null = null;
	private azurePush: SpeechSDK.PushAudioInputStream | null = null;
	// true only while WE are stopping — suppresses auto-reconnect on the
	// recognizer's EndOfStream/canceled event.
	private userStopping = false;
	private azureReconnecting = false;
	private azureSysReconnecting = false;

	// panel
	private view: EchoMeetingView | null = null;
	private phase: Phase = "idle";
	private lastNotePath = "";
	private lastViewAt = 0;
	private lastViewPhase: Phase | null = null;

	get isRecording(): boolean {
		return this.recorder !== null && this.recorder.state === "recording";
	}

	async onload() {
		await this.loadSettings();

		addIcon(ECHO_ICON, ECHO_ICON_SVG);

		this.statusEl = this.addStatusBarItem();
		this.renderStatus();

		this.registerView(VIEW_TYPE_ECHO, (leaf) => {
			this.view = new EchoMeetingView(leaf, this);
			return this.view;
		});

		// Mic-with-echo icon opens the panel (which shows the plan + start/stop).
		this.addRibbonIcon(ECHO_ICON, "Echo: open meeting panel", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-panel",
			name: "Open meeting panel",
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: "toggle-meeting-recording",
			name: "Start/stop meeting recording",
			callback: () => void this.toggleRecording(),
		});

		this.addCommand({
			id: "process-current-note",
			name: "Transcribe + summarize recording in current note",
			callback: () => void this.processActiveNote(),
		});

		this.addSettingTab(new EchoSettingTab(this.app, this));
	}

	async onunload() {
		if (this.isRecording) await this.stopRecording();
		this.teardownStream();
		this.teardownRealtime();
	}

	/* -------------------------------------------------------------- */
	/* Panel (sidebar)                                                */
	/* -------------------------------------------------------------- */

	async activateView() {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO)[0];
		if (!leaf) {
			const right = workspace.getRightLeaf(false);
			if (!right) return;
			leaf = right;
			await leaf.setViewState({ type: VIEW_TYPE_ECHO, active: true });
		}
		workspace.revealLeaf(leaf);
		this.updateView();
	}

	private updateView() {
		if (!this.view) return;
		// Throttle: render immediately on a phase change, else at most ~1.5/s.
		// (Azure streams many partials/sec; rebuilding the panel each one froze the UI.)
		const now = Date.now();
		if (this.phase === this.lastViewPhase && now - this.lastViewAt < 650) return;
		this.lastViewAt = now;
		this.lastViewPhase = this.phase;
		this.view.render();
	}

	/** Snapshot the panel reads to render itself. */
	panelSnapshot() {
		const sttForMode =
			this.settings.mode === "realtime" ? this.settings.streamModel : this.settings.sttModel;
		const liveText = [...this.finals, this.partial ? `…${this.partial}` : ""]
			.filter(Boolean)
			.join("\n");
		return {
			phase: this.phase,
			recording: this.isRecording,
			seconds: this.isRecording ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
			mode: this.settings.mode,
			stt: sttForMode,
			summaryModel: this.settings.summaryModel,
			provider: this.settings.sttProvider,
			noteFolder: this.settings.noteFolder,
			audioFolder: this.settings.audioFolder,
			transcript: liveText,
			notePath: this.liveNote?.path ?? this.lastNotePath,
		};
	}

	/* -------------------------------------------------------------- */
	/* Recording control                                              */
	/* -------------------------------------------------------------- */

	async toggleRecording() {
		try {
			if (this.isRecording) await this.stopRecording();
			else await this.startRecording();
		} catch (err) {
			console.error("[echo-meeting] recording error", err);
			new Notice(`Echo: ${this.msg(err)}`);
		}
	}

	private async startRecording() {
		this.activeMode = this.settings.mode;
		this.mediaStream = await this.buildInputStream();

		const mime = this.pickMimeType();
		this.recorder = new MediaRecorder(
			this.mediaStream,
			mime ? { mimeType: mime } : undefined,
		);
		this.chunks = [];
		this.recorder.ondataavailable = (e: BlobEvent) => {
			if (e.data.size > 0) this.chunks.push(e.data);
		};
		this.recorder.start();
		this.startedAt = Date.now();
		this.phase = "recording";
		this.startTimer();

		if (this.activeMode === "realtime") {
			await this.beginRealtime(mime ? this.extFor(mime) : "webm");
		} else {
			new Notice("Echo: recording started");
		}
		this.renderStatus();
	}

	private stopRecording(): Promise<void> {
		return new Promise((resolve) => {
			const rec = this.recorder;
			if (!rec) {
				resolve();
				return;
			}
			rec.onstop = async () => {
				this.stopTimer();
				const blob = new Blob(this.chunks, { type: rec.mimeType || "audio/webm" });
				const mime = rec.mimeType || "audio/webm";
				this.teardownStream();
				this.renderStatus(); // clear "REC mm:ss" now, not after transcribe+summarize
				try {
					if (this.activeMode === "realtime") await this.finishRealtime(blob, mime);
					else await this.persistBatch(blob, mime);
				} catch (err) {
					console.error("[echo-meeting] finalize error", err);
					new Notice(`Echo: ${this.msg(err)}`);
				}
				this.renderStatus();
				resolve();
			};
			rec.stop();
			// Stop streaming graph immediately; keep ws open briefly for trailing finals.
			this.stopAudioGraph();
		});
	}

	/* -------------------------------------------------------------- */
	/* Batch mode                                                     */
	/* -------------------------------------------------------------- */

	private async persistBatch(blob: Blob, mime: string) {
		const { note, audioPath, base } = await this.saveAudioAndNote(blob, mime);
		new Notice(`Echo: saved → ${base}.md`);
		await this.openNote(note);
		if (this.settings.autoProcess) {
			await this.process(note, blob, this.basename(audioPath));
		}
	}

	/* -------------------------------------------------------------- */
	/* Realtime mode                                                  */
	/* -------------------------------------------------------------- */

	private async beginRealtime(ext: string) {
		// Create the note up front so the live transcript has a home.
		const ts = moment();
		const base = `${ts.format("YYYY-MM-DD-HHmm")}-${this.settings.filePrefix}`;
		await this.ensureFolder(this.settings.audioFolder);
		await this.ensureFolder(this.settings.noteFolder);
		this.liveAudioPath = normalizePath(`${this.settings.audioFolder}/${base}.${ext}`);
		const notePath = normalizePath(`${this.settings.noteFolder}/${base}.md`);
		this.liveNote = await this.app.vault.create(
			notePath,
			this.noteMarkdown(ts, this.liveAudioPath),
		);
		this.lastNotePath = this.liveNote.path;
		this.updateView();
		await this.openNote(this.liveNote);

		this.finals = [];
		this.partial = "";
		this.userStopping = false;
		this.activeUseSystem = false;
		this.azureReconnecting = false;
		this.azureSysReconnecting = false;

		try {
			if (this.settings.streamModel === "azure-direct") {
				// Decide whether to capture system audio (the far end).
				let useSystem = this.settings.systemViaWs;
				if (this.settings.autoByOutput) {
					const phones = await this.isHeadphoneOutput();
					useSystem = phones;
					new Notice(
						phones
							? "Echo: 🎧 耳机 → 抓系统声(EchoCapture)"
							: "Echo: 🔈 外放 → 只用麦克风",
					);
				}
				this.activeUseSystem = useSystem;
				if (useSystem && this.settings.autoEchoCapture) {
					await this.spawnEchoCapture(this.wsPort());
				}
				await this.startAzure();
				if (useSystem) await this.startAzureSystemWs();
				new Notice("Echo: live (Azure direct · en/zh auto)");
			} else {
				await this.openStream();
				new Notice("Echo: live recording (realtime)");
			}
		} catch (err) {
			new Notice(
				`Echo: live unavailable (${this.msg(err)}) — recording; will transcribe on stop`,
			);
			this.teardownRealtime();
		}
	}

	/* -------------------------------------------------------------- */
	/* Azure Speech SDK — direct (bypasses the server relay)          */
	/* -------------------------------------------------------------- */

	/** Parse `export KEY="value"` lines from the configured env.sh. */
	private async readEnv(): Promise<Record<string, string>> {
		const out: Record<string, string> = {};
		try {
			const txt = await fsp.readFile(this.envFile(), "utf8");
			for (const line of txt.split("\n")) {
				const m = line.match(
					/^\s*export\s+([A-Z0-9_]+)=(?:"([^"]*)"|'([^']*)'|([^\s#]*))/,
				);
				if (m) out[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
			}
		} catch {
			/* no env file */
		}
		return out;
	}

	private async startAzure() {
		const env = await this.readEnv();
		const key = env.AZURE_SPEECH_KEY;
		const region = env.AZURE_SPEECH_REGION || "eastus";
		if (!key) throw new Error("AZURE_SPEECH_KEY missing in env.sh");

		const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(key, region);
		// Switch languages mid-stream (English <-> Chinese).
		speechConfig.setProperty(
			SpeechSDK.PropertyId.SpeechServiceConnection_LanguageIdMode,
			"Continuous",
		);
		const auto = SpeechSDK.AutoDetectSourceLanguageConfig.fromLanguages([
			"en-US",
			"zh-CN",
		]);
		let audioConfig: SpeechSDK.AudioConfig;
		if (this.settings.systemDeviceId && this.mediaStream) {
			// Dual source: push the MIXED stream's PCM into Azure.
			const fmt = SpeechSDK.AudioStreamFormat.getWaveFormatPCM(STREAM_SAMPLE_RATE, 16, 1);
			const push = SpeechSDK.AudioInputStream.createPushStream(fmt);
			this.azurePush = push;
			audioConfig = SpeechSDK.AudioConfig.fromStreamInput(push);
			await this.pumpMixedToPush(push);
		} else {
			audioConfig = this.settings.inputDeviceId
				? SpeechSDK.AudioConfig.fromMicrophoneInput(this.settings.inputDeviceId)
				: SpeechSDK.AudioConfig.fromDefaultMicrophoneInput();
		}
		// Show the 🎙️ source tag when there's a 2nd channel or diarization on.
		const base = this.activeUseSystem || this.settings.diarize ? "🎙️" : "";
		this.azureRecognizer = await this.startAzureRec(
			speechConfig,
			auto,
			audioConfig,
			base,
			true,
			() => void this.reconnectAzureMain(),
		);
	}

	/** Re-establish the primary (mic) recognizer after an unexpected Azure drop. */
	private async reconnectAzureMain() {
		if (this.userStopping || this.azureReconnecting) return;
		this.azureReconnecting = true;
		new Notice("Echo: Azure 掉线，重连中… ↻");
		this.stopAzure(); // clears azureRecognizer + its audio graph
		for (let attempt = 1; attempt <= 6 && !this.userStopping; attempt++) {
			await this.delay(1200 * attempt);
			if (this.userStopping) break;
			try {
				await this.startAzure();
				new Notice("Echo: Azure 已重连 ✅ (转录继续)");
				this.azureReconnecting = false;
				return;
			} catch (e) {
				console.error("[echo-meeting] azure reconnect attempt", attempt, e);
			}
		}
		this.azureReconnecting = false;
		if (!this.userStopping) {
			new Notice("Echo: Azure 重连失败 — 录音继续，停止后整段重转");
		}
	}

	/** Re-establish the system-audio (far-end) recognizer after a drop. */
	private async reconnectAzureSys() {
		if (this.userStopping || this.azureSysReconnecting) return;
		this.azureSysReconnecting = true;
		this.stopAzureSystem();
		for (let attempt = 1; attempt <= 6 && !this.userStopping; attempt++) {
			await this.delay(1200 * attempt);
			if (this.userStopping) break;
			try {
				await this.startAzureSystemWs();
				this.azureSysReconnecting = false;
				return;
			} catch (e) {
				console.error("[echo-meeting] azure sys reconnect attempt", attempt, e);
			}
		}
		this.azureSysReconnecting = false;
	}

	/**
	 * Create + start an Azure recognizer for one channel. With diarization on,
	 * uses ConversationTranscriber → tags each line with the speaker (S1/S2…).
	 */
	private async startAzureRec(
		speechConfig: SpeechSDK.SpeechConfig,
		auto: SpeechSDK.AutoDetectSourceLanguageConfig,
		audioConfig: SpeechSDK.AudioConfig,
		source: string,
		showPartial: boolean,
		onCancel?: () => void,
	): Promise<SpeechSDK.SpeechRecognizer | SpeechSDK.ConversationTranscriber> {
		// Azure drops long streams (network blip, token refresh, F0 throttling).
		// A canceled with reason=Error means the recognizer is dead — while WE are
		// not stopping — so let the caller re-establish it instead of going silent.
		const handleCancel = (reason: SpeechSDK.CancellationReason, msg: string) => {
			console.error("[echo-meeting] azure canceled:", reason, msg);
			if (
				!this.userStopping &&
				onCancel &&
				reason === SpeechSDK.CancellationReason.Error
			) {
				onCancel();
			}
		};
		if (this.settings.diarize) {
			const tr = SpeechSDK.ConversationTranscriber.FromConfig(speechConfig, auto, audioConfig);
			tr.transcribing = (_s, e) => {
				if (showPartial) {
					this.partial = e.result.text;
					this.renderStatus();
				}
			};
			tr.transcribed = (_s, e) => {
				if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech && e.result.text) {
					this.onAzureFinal(e.result.text, this.spkTag(source, e.result.speakerId));
				}
			};
			tr.canceled = (_s, e) => handleCancel(e.reason, e.errorDetails);
			await new Promise<void>((resolve, reject) => {
				tr.startTranscribingAsync(() => resolve(), (err) => reject(new Error(String(err))));
			});
			return tr;
		}
		const rec = SpeechSDK.SpeechRecognizer.FromConfig(speechConfig, auto, audioConfig);
		rec.recognizing = (_s, e) => {
			if (showPartial) {
				this.partial = e.result.text;
				this.renderStatus();
			}
		};
		rec.recognized = (_s, e) => {
			if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech && e.result.text) {
				this.onAzureFinal(e.result.text, source ? `${source} ` : "");
			}
		};
		rec.canceled = (_s, e) => handleCancel(e.reason, e.errorDetails);
		await new Promise<void>((resolve, reject) => {
			rec.startContinuousRecognitionAsync(
				() => resolve(),
				(err) => reject(new Error(String(err))),
			);
		});
		return rec;
	}

	/** "🎙️" + "Guest-2" -> "🎙️ S2 ". */
	private spkTag(source: string, speakerId?: string): string {
		const src = source || "🗣️";
		if (!speakerId || speakerId === "Unknown") return `${src} `;
		const n = /(\d+)/.exec(speakerId);
		return `${src} S${n ? n[1] : speakerId} `;
	}

	private onAzureFinal(text: string, tag: string) {
		const elapsed = this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0;
		this.finals.push(`[${this.fmtDuration(elapsed)}] ${tag}${text}`);
		this.partial = "";
		void this.renderLiveTranscript();
		this.renderStatus();
	}

	/* -------------------------------------------------------------- */
	/* EchoCapture helper management + output-device detection        */
	/* -------------------------------------------------------------- */

	private wsPort(): number {
		try {
			return Number(new URL(this.settings.systemWsUrl).port) || 9123;
		} catch {
			return 9123;
		}
	}

	/** Spawn the native EchoCapture helper streaming on ws://…:port. */
	private spawnEchoCapture(port: number): Promise<void> {
		return new Promise((resolve) => {
			const bin = this.settings.echoCapturePath || DEFAULT_ECHO_BIN;
			try {
				const proc = spawn(bin, ["--ws", String(port)]);
				this.echoCaptureProc = proc;
				proc.on("error", (e) => {
					console.error("[echo-meeting] EchoCapture spawn error", e);
					new Notice("Echo: 无法启动 EchoCapture — 检查设置里的路径");
				});
				proc.stderr?.on("data", (d: Buffer) =>
					console.log("[echo-capture]", d.toString().trim()),
				);
			} catch (e) {
				console.error("[echo-meeting] EchoCapture spawn threw", e);
			}
			// Give the ws server ~1.2s to come up before we connect.
			window.setTimeout(resolve, 1200);
		});
	}

	private killEchoCapture() {
		if (this.echoCaptureProc) {
			try {
				this.echoCaptureProc.kill();
			} catch {
				/* noop */
			}
			this.echoCaptureProc = null;
		}
	}

	/** True if the macOS default OUTPUT looks like headphones/AirPods. */
	private async isHeadphoneOutput(): Promise<boolean> {
		try {
			const out = await this.sh("system_profiler SPAudioDataType");
			const lines = out.split("\n");
			const idx = lines.findIndex((l) => /Default Output Device:\s*Yes/.test(l));
			if (idx < 0) return false;
			for (let i = idx - 1; i >= 0; i--) {
				const m = lines[i].match(/^\s+(\S.*):\s*$/); // device header ends with ":"
				if (m) {
					const name = m[1].toLowerCase();
					if (/speaker|built-?in|macbook|display|monitor/.test(name)) return false;
					if (/airpod|headphone|buds|beats|earphone|wh-|wf-|momentum|sony|bose/.test(name))
						return true;
					return false; // unknown device → mic-only (safe)
				}
			}
		} catch {
			/* fall through */
		}
		return false;
	}

	private sh(cmd: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const proc = spawn("bash", ["-c", cmd]);
			let out = "";
			proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
			proc.on("error", reject);
			proc.on("close", () => resolve(out));
		});
	}

	/** 2nd Azure recognizer fed by the EchoCapture helper (system audio) over ws. */
	private async startAzureSystemWs() {
		const env = await this.readEnv();
		const key = env.AZURE_SPEECH_KEY;
		const region = env.AZURE_SPEECH_REGION || "eastus";
		if (!key) return;

		const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(key, region);
		speechConfig.setProperty(
			SpeechSDK.PropertyId.SpeechServiceConnection_LanguageIdMode,
			"Continuous",
		);
		const auto = SpeechSDK.AutoDetectSourceLanguageConfig.fromLanguages(["en-US", "zh-CN"]);
		const fmt = SpeechSDK.AudioStreamFormat.getWaveFormatPCM(STREAM_SAMPLE_RATE, 16, 1);
		const push = SpeechSDK.AudioInputStream.createPushStream(fmt);
		this.azureSysPush = push;
		const audioConfig = SpeechSDK.AudioConfig.fromStreamInput(push);

		// Connect to EchoCapture; if it's not running, just skip system audio.
		const ws = new WebSocket(this.settings.systemWsUrl);
		ws.binaryType = "arraybuffer";
		this.sysWs = ws;
		ws.onmessage = (ev) => {
			if (ev.data instanceof ArrayBuffer) this.azureSysPush?.write(ev.data);
		};
		await new Promise<void>((resolve) => {
			const to = window.setTimeout(() => {
				new Notice("Echo: EchoCapture not reachable — system audio off");
				resolve();
			}, 3000);
			ws.onopen = () => {
				window.clearTimeout(to);
				new Notice("Echo: connected to EchoCapture (system audio)");
				resolve();
			};
			ws.addEventListener("error", () => {
				window.clearTimeout(to);
				resolve();
			});
		});

		this.azureSysRecognizer = await this.startAzureRec(
			speechConfig,
			auto,
			audioConfig,
			"🔊",
			false,
			() => void this.reconnectAzureSys(),
		);
	}

	private stopAzureSystem() {
		if (this.sysWs) {
			try {
				this.sysWs.close();
			} catch {
				/* noop */
			}
			this.sysWs = null;
		}
		if (this.azureSysRecognizer) {
			const r = this.azureSysRecognizer;
			this.azureSysRecognizer = null;
			this.stopRec(r);
		}
		if (this.azureSysPush) {
			try {
				this.azureSysPush.close();
			} catch {
				/* noop */
			}
			this.azureSysPush = null;
		}
	}

	/** Mix-stream → 16k Int16 PCM → Azure push stream. */
	private async pumpMixedToPush(push: SpeechSDK.PushAudioInputStream) {
		if (!this.mediaStream) return;
		const ctx = new AudioContext({ sampleRate: STREAM_SAMPLE_RATE });
		this.azureCtx = ctx;
		const url = URL.createObjectURL(
			new Blob([PCM_WORKLET], { type: "application/javascript" }),
		);
		try {
			await ctx.audioWorklet.addModule(url);
		} finally {
			URL.revokeObjectURL(url);
		}
		const src = ctx.createMediaStreamSource(this.mediaStream);
		const node = new AudioWorkletNode(ctx, "echo-pcm");
		node.port.onmessage = (e: MessageEvent) => {
			this.azurePush?.write(e.data as ArrayBuffer);
		};
		src.connect(node);
		node.connect(ctx.destination);
	}

	private stopAzure() {
		if (this.azurePush) {
			try {
				this.azurePush.close();
			} catch {
				/* noop */
			}
			this.azurePush = null;
		}
		if (this.azureCtx) {
			void this.azureCtx.close().catch(() => undefined);
			this.azureCtx = null;
		}
		const rec = this.azureRecognizer;
		if (!rec) return;
		this.azureRecognizer = null;
		this.stopRec(rec);
	}

	private stopRec(rec: SpeechSDK.SpeechRecognizer | SpeechSDK.ConversationTranscriber) {
		try {
			if ("stopTranscribingAsync" in rec) {
				rec.stopTranscribingAsync(
					() => rec.close(),
					() => rec.close(),
				);
			} else {
				rec.stopContinuousRecognitionAsync(
					() => rec.close(),
					() => rec.close(),
				);
			}
		} catch {
			/* noop */
		}
	}

	private async openStream() {
		const ctx = new AudioContext({ sampleRate: STREAM_SAMPLE_RATE });
		this.audioCtx = ctx;
		const url = URL.createObjectURL(
			new Blob([PCM_WORKLET], { type: "application/javascript" }),
		);
		try {
			await ctx.audioWorklet.addModule(url);
		} finally {
			URL.revokeObjectURL(url);
		}

		const ws = new WebSocket(this.settings.sttStreamUrl);
		ws.binaryType = "arraybuffer";
		this.ws = ws;
		ws.onmessage = (ev) => this.onStreamMessage(ev);
		ws.onerror = () => console.error("[echo-meeting] ws error");

		await new Promise<void>((resolve, reject) => {
			const to = window.setTimeout(() => reject(new Error("ws timeout")), 5000);
			ws.onopen = () => {
				window.clearTimeout(to);
				resolve();
			};
			ws.addEventListener("error", () => {
				window.clearTimeout(to);
				reject(new Error("ws connect failed"));
			});
		});

		// Select the streaming model (e.g. "azure", "whisper-large-v3-turbo",
		// "sensevoice") before any audio frames are sent.
		if (this.settings.streamModel) {
			ws.send(JSON.stringify({ model: this.settings.streamModel }));
		}

		const src = ctx.createMediaStreamSource(this.mediaStream as MediaStream);
		const node = new AudioWorkletNode(ctx, "echo-pcm");
		node.port.onmessage = (e: MessageEvent) => {
			if (this.ws && this.ws.readyState === WebSocket.OPEN) {
				this.ws.send(e.data as ArrayBuffer);
			}
		};
		src.connect(node);
		node.connect(ctx.destination); // silent (worklet writes no output)
		this.srcNode = src;
		this.workletNode = node;
	}

	private onStreamMessage(ev: MessageEvent) {
		let data: { text?: string; is_final?: boolean };
		try {
			data = JSON.parse(typeof ev.data === "string" ? ev.data : "");
		} catch {
			return;
		}
		const text = (data.text ?? "").trim();
		if (!text) return;
		if (data.is_final) {
			// Only finalized sentences are written to the note file (low churn);
			// the panel shows the live in-progress words without any file writes.
			this.finals.push(text);
			this.partial = "";
			void this.renderLiveTranscript();
		} else {
			this.partial = text; // panel-only; no file write
		}
		this.renderStatus();
	}

	private async renderLiveTranscript() {
		if (!this.liveNote) return;
		// Wrap the transcript in a foldable Obsidian callout so it stays compact
		// in the note (collapse to one line; expand to read). Watch it live in
		// the side panel instead.
		const body = this.finals.length
			? `> [!quote]- Live transcript (${this.finals.length} lines)\n` +
				this.finals.map((l) => `> ${l}`).join("\n")
			: "_listening…_";
		await this.writeSection(this.liveNote, "Transcript", body);
	}

	private async finishRealtime(blob: Blob, mime: string) {
		// We are stopping on purpose — suppress recognizer auto-reconnect.
		this.userStopping = true;
		if (this.azureRecognizer) {
			// Stop Azure; give trailing `recognized` events a moment to land.
			this.stopAzure();
			await this.delay(900);
		} else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			// Server WS: signal end so it flushes a final is_final + done.
			try {
				this.ws.send("END");
			} catch {
				/* noop */
			}
			await this.delay(2500);
		}
		this.teardownRealtime();

		// Save the full audio next to the note created at start.
		const buf = await blob.arrayBuffer();
		if (this.liveAudioPath) {
			await this.app.vault.createBinary(this.liveAudioPath, buf).catch(() => {
				/* if it somehow exists, ignore */
			});
		}
		const note = this.liveNote;
		await this.renderLiveTranscript();

		if (!note) return;

		// With EchoCapture on, the LIVE transcript already has BOTH sides
		// (🎙️ you + 🔊 them, timestamped). The mic-only batch would LOSE the far
		// end, so keep the live transcript. Otherwise re-transcribe clean.
		const haveLive = this.finals.length > 0;
		// If the live transcript stops far short of the recording length, the
		// stream died mid-meeting — the live text is truncated and must NOT be
		// trusted. Force a full re-transcribe in that case.
		const recSec = this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0;
		const liveSec = this.lastLiveTimestampSec();
		const truncated =
			recSec > 90 && recSec - liveSec > 60 && liveSec < recSec * 0.8;
		const keepLive = this.activeUseSystem && haveLive && !truncated;
		if (!keepLive && (this.settings.reTranscribe || !haveLive || truncated)) {
			this.phase = "transcribing";
			this.updateView();
			if (truncated) {
				new Notice(
					`Echo: 实时转录只到 ${this.fmtDuration(liveSec)} / 录音 ${this.fmtDuration(recSec)} — 整段用 Azure 重转…`,
				);
			} else {
				new Notice("Echo: finalizing transcript (Azure batch)…");
			}
			try {
				const clean = await this.transcribe(blob, this.basename(this.liveAudioPath));
				if (clean) await this.writeSection(note, "Transcript", clean);
			} catch (err) {
				new Notice(`Echo: final transcription failed — ${this.msg(err)}`);
			}
		}

		// Summarize from whatever transcript we now have.
		await this.summarizeNote(note);
		this.liveNote = null;
		this.liveAudioPath = "";
	}

	/* -------------------------------------------------------------- */
	/* STT + summary (shared)                                         */
	/* -------------------------------------------------------------- */

	private async processActiveNote() {
		const note = this.app.workspace.getActiveFile();
		if (!note) {
			new Notice("Echo: no active note");
			return;
		}
		try {
			const { blob, name } = await this.audioFromNote(note);
			await this.process(note, blob, name);
		} catch (err) {
			console.error("[echo-meeting] process error", err);
			new Notice(`Echo: ${this.msg(err)}`);
		}
	}

	private async process(note: TFile, blob: Blob, filename: string) {
		this.phase = "transcribing";
		this.updateView();
		new Notice("Echo: transcribing…");
		let transcript: string;
		try {
			transcript = await this.transcribe(blob, filename);
		} catch (err) {
			new Notice(`Echo: transcription failed — ${this.msg(err)}`);
			this.phase = "done";
			this.updateView();
			return;
		}
		await this.writeSection(note, "Transcript", transcript || "_(empty)_");
		if (!transcript) {
			this.phase = "done";
			this.updateView();
			return;
		}
		await this.summarizeNote(note, transcript);
	}

	private async summarizeNote(note: TFile, transcript?: string) {
		const text = transcript ?? this.sectionBody(await this.app.vault.read(note), "Transcript");
		if (!text || text.startsWith("_")) {
			this.phase = "done";
			this.updateView();
			return; // nothing real to summarize
		}
		this.phase = "summarizing";
		this.updateView();
		new Notice("Echo: summarizing…");
		try {
			const summary = await this.summarize(text);
			await this.writeSection(note, "Summary", summary);
			new Notice("Echo: transcript + summary ready ✅");
		} catch (err) {
			new Notice(`Echo: summary failed — ${this.msg(err)}`);
		}
		// Cleaned, topic-organized conversation — its own section, best-effort.
		try {
			const convo = this.foldConversation(await this.conversation(text));
			await this.writeSection(note, "Conversation", convo);
			new Notice("Echo: conversation ready ✅");
		} catch (err) {
			new Notice(`Echo: conversation failed — ${this.msg(err)}`);
		}
		// Auto-title the note from the transcript.
		try {
			const title = await this.titleOf(text);
			if (title) await this.retitleNote(note, title);
		} catch (err) {
			console.error("[echo-meeting] title failed", err);
		}
		this.phase = "done";
		this.updateView();
	}

	private async transcribe(blob: Blob, filename: string): Promise<string> {
		if (this.settings.sttProvider === "openai") {
			return this.transcribeOpenAI(blob, filename);
		}
		// "local" now means Azure Fast Transcription, called DIRECTLY with the
		// env.sh key — no third-party relay server.
		return this.transcribeAzureBatch(blob, filename);
	}

	/** Largest [m:ss] timestamp seen in the live transcript, in seconds. */
	private lastLiveTimestampSec(): number {
		let max = 0;
		for (const l of this.finals) {
			const m = /^\[(\d+):(\d{2})\]/.exec(l);
			if (m) max = Math.max(max, Number(m[1]) * 60 + Number(m[2]));
		}
		return max;
	}

	/** Locate an ffmpeg binary (GUI-launched Obsidian has a minimal PATH). */
	private async resolveFfmpeg(): Promise<string> {
		if (this.settings.ffmpegPath) return this.settings.ffmpegPath;
		for (const p of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
			try {
				await fsp.access(p);
				return p;
			} catch {
				/* next */
			}
		}
		return "ffmpeg";
	}

	/** Turn Azure fast-transcription phrases into timestamped, diarized lines. */
	private formatAzurePhrases(json: {
		phrases?: Array<{ speaker?: number; offsetMilliseconds?: number; text?: string }>;
		combinedPhrases?: Array<{ text?: string }>;
	}): string {
		const ph = json.phrases ?? [];
		const lines = ph
			.filter((p) => (p.text ?? "").trim())
			.map((p) => {
				const sec = Math.round((p.offsetMilliseconds ?? 0) / 1000);
				const spk = p.speaker != null ? `S${p.speaker} ` : "";
				return `[${this.fmtDuration(sec)}] 🎙️ ${spk}${(p.text ?? "").trim()}`;
			});
		if (!lines.length) return (json.combinedPhrases?.[0]?.text ?? "").trim();
		return (
			`> [!quote]- Full transcript (Azure batch · ${lines.length} lines)\n` +
			lines.map((l) => `> ${l}`).join("\n")
		);
	}

	/**
	 * Whole-file transcription via Azure Fast Transcription API, called directly
	 * with AZURE_SPEECH_KEY/REGION from env.sh. Transcodes the recording to 16k
	 * mono mp3 first (Azure won't ingest webm/opus).
	 */
	private async transcribeAzureBatch(blob: Blob, filename: string): Promise<string> {
		const env = await this.readEnv();
		const key = env.AZURE_SPEECH_KEY;
		const region = env.AZURE_SPEECH_REGION || "eastus";
		if (!key) throw new Error("AZURE_SPEECH_KEY missing in env.sh");

		const safe = (filename || "audio.webm").replace(/[^\w.\-]/g, "_");
		const src = pathJoin(tmpdir(), `echo-${Date.now()}-${safe}`);
		const mp3 = `${src}.16k.mp3`;
		await fsp.writeFile(src, Buffer.from(await blob.arrayBuffer()));
		try {
			const ff = await this.resolveFfmpeg();
			await this.sh(
				`${shQuote(ff)} -y -i ${shQuote(src)} -ac 1 -ar 16000 -c:a libmp3lame -q:a 5 ${shQuote(mp3)} -loglevel error`,
			);
			const audio = new Uint8Array(await fsp.readFile(mp3));

			const boundary = `----echo${Math.random().toString(16).slice(2)}`;
			const enc = new TextEncoder();
			const def = JSON.stringify({
				locales: ["zh-CN", "en-US"],
				profanityFilterMode: "None",
				diarization: { maxSpeakers: 6, enabled: true },
			});
			const pre = enc.encode(
				`--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="audio.mp3"\r\n` +
					`Content-Type: audio/mpeg\r\n\r\n`,
			);
			const mid = enc.encode(
				`\r\n--${boundary}\r\nContent-Disposition: form-data; name="definition"\r\n` +
					`Content-Type: application/json\r\n\r\n${def}\r\n--${boundary}--\r\n`,
			);
			const body = new Uint8Array(pre.length + audio.length + mid.length);
			body.set(pre, 0);
			body.set(audio, pre.length);
			body.set(mid, pre.length + audio.length);

			const res = await requestUrl({
				url: `https://${region}.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe?api-version=2024-11-15`,
				method: "POST",
				contentType: `multipart/form-data; boundary=${boundary}`,
				headers: { "Ocp-Apim-Subscription-Key": key },
				body: body.buffer,
				throw: false,
			});
			if (res.status < 200 || res.status >= 300) {
				throw new Error(`Azure STT ${res.status}: ${String(res.text).slice(0, 200)}`);
			}
			return this.formatAzurePhrases(
				res.json as Parameters<EchoMeetingPlugin["formatAzurePhrases"]>[0],
			);
		} finally {
			await fsp.unlink(src).catch(() => undefined);
			await fsp.unlink(mp3).catch(() => undefined);
		}
	}

	/** OpenAI batch: write blob to a temp file, run echo_transcribe.py with the
	 *  key sourced from env.sh by bash (never persisted by the plugin). */
	private async transcribeOpenAI(blob: Blob, filename: string): Promise<string> {
		const safe = filename.replace(/[^\w.\-]/g, "_") || "audio.webm";
		const tmp = pathJoin(tmpdir(), `echo-${Date.now()}-${safe}`);
		await fsp.writeFile(tmp, Buffer.from(await blob.arrayBuffer()));
		try {
			return await this.runPythonEnv("echo_transcribe.py", [
				tmp,
				"--model",
				this.settings.openaiModel,
			]);
		} finally {
			await fsp.unlink(tmp).catch(() => undefined);
		}
	}

	/** Spawn a bundled Python script with env.sh sourced first (for secrets). */
	private runPythonEnv(scriptName: string, args: string[]): Promise<string> {
		return new Promise((resolve, reject) => {
			const py = this.settings.pythonPath || `${this.pluginDir()}/py/.venv/bin/python`;
			const script = `${this.pluginDir()}/py/${scriptName}`;
			const inner = [py, script, ...args].map(shQuote).join(" ");
			const proc = spawn("bash", [
				"-c",
				`source ${shQuote(this.envFile())} >/dev/null 2>&1; ${inner}`,
			]);
			let out = "";
			let err = "";
			proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
			proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
			proc.on("error", reject);
			proc.on("close", (code: number) =>
				code === 0 ? resolve(out.trim()) : reject(new Error(err.trim() || `python exited ${code}`)),
			);
		});
	}

	private vaultBase(): string {
		const adapter = this.app.vault.adapter;
		return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
	}

	private envFile(): string {
		return this.settings.envPath || `${this.vaultBase()}/env.sh`;
	}

	private runSummarizer(transcript: string, args: string[]): Promise<string> {
		return new Promise((resolve, reject) => {
			const py = this.settings.pythonPath || `${this.pluginDir()}/py/.venv/bin/python`;
			const script = this.settings.scriptPath || `${this.pluginDir()}/py/echo_summarize.py`;
			const proc = spawn(py, [script, ...args]);
			let out = "";
			let err = "";
			proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
			proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
			proc.on("error", reject);
			proc.on("close", (code: number) => {
				if (code === 0) resolve(out.trim());
				else reject(new Error(err.trim() || `python exited ${code}`));
			});
			proc.stdin.write(transcript);
			proc.stdin.end();
		});
	}

	private summarize(transcript: string): Promise<string> {
		return this.runSummarizer(transcript, ["--model", this.settings.summaryModel]);
	}

	/** Cleaned, topic-organized conversation (emoji-rich, per-topic Gist). */
	private conversation(transcript: string): Promise<string> {
		return this.runSummarizer(transcript, ["--conversation", "--model", this.settings.summaryModel]);
	}

	/** Deterministically collapse each topic's dialogue into a foldable callout,
	 *  keeping the `### ` heading + `> 💡 Gist` line visible as the skim layer.
	 *  Done in code (not the prompt) so a single missing `>` can't break a callout.
	 *  Idempotent: if the model already emitted the callouts, returns input as-is. */
	private foldConversation(body: string): string {
		if (!body || body.includes("[!quote]- 💬")) return body;
		const lines = body.split("\n");
		const out: string[] = [];
		let i = 0;
		// Preamble (banner etc.) up to the first topic heading.
		while (i < lines.length && !lines[i].startsWith("### ")) out.push(lines[i++]);
		const flush = (buf: string[]) => {
			while (buf.length && buf[0].trim() === "") buf.shift();
			while (buf.length && buf[buf.length - 1].trim() === "") buf.pop();
			if (!buf.length) return;
			out.push("> [!quote]- 💬 Full exchange");
			for (const l of buf) out.push(l.trim() === "" ? ">" : `> ${l}`);
			out.push("");
		};
		while (i < lines.length) {
			if (!lines[i].startsWith("### ")) { i++; continue; }
			out.push(lines[i++]);                                   // topic heading
			while (i < lines.length && lines[i].trim() === "") i++; // skip blanks
			while (i < lines.length && lines[i].startsWith(">")) out.push(lines[i++]); // Gist line(s)
			out.push("");
			const buf: string[] = [];
			while (i < lines.length && !lines[i].startsWith("### ") && lines[i].trim() !== "---") buf.push(lines[i++]);
			flush(buf);
			if (i < lines.length && lines[i].trim() === "---") i++; // drop separators
		}
		return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	}

	private titleOf(transcript: string): Promise<string> {
		return this.runSummarizer(transcript, ["--title", "--model", "haiku"]);
	}

	/** Rename the note + update its # heading + frontmatter title from the transcript. */
	private async retitleNote(note: TFile, title: string) {
		const clean = title.replace(/["'“”‘’]/g, "").replace(/\.$/, "").trim();
		if (!clean) return;
		await this.app.vault.process(note, (data) => {
			let out = data.replace(/^#\s+.*$/m, `# ${clean}`);
			out = /^title:/m.test(out)
				? out.replace(/^title:.*$/m, `title: ${clean}`)
				: out.replace(/^---\n/, `---\ntitle: ${clean}\n`);
			return out;
		});
		const safe = clean.replace(/[\\/:*?"<>|#^[\]]/g, "").trim().slice(0, 60);
		const prefix = note.basename.replace(/-meeting$/, "");
		const dir = note.parent?.path ?? this.settings.noteFolder;
		const newPath = normalizePath(`${dir}/${prefix} ${safe}.md`);
		if (newPath !== note.path) {
			await this.app.fileManager
				.renameFile(note, newPath)
				.catch((e) => console.error("[echo-meeting] rename failed", e));
		}
	}

	/* -------------------------------------------------------------- */
	/* Note helpers                                                   */
	/* -------------------------------------------------------------- */

	private async saveAudioAndNote(
		blob: Blob,
		mime: string,
	): Promise<{ note: TFile; audioPath: string; base: string }> {
		const ts = moment();
		const base = `${ts.format("YYYY-MM-DD-HHmm")}-${this.settings.filePrefix}`;
		const ext = this.extFor(mime);
		await this.ensureFolder(this.settings.audioFolder);
		await this.ensureFolder(this.settings.noteFolder);
		const audioPath = normalizePath(`${this.settings.audioFolder}/${base}.${ext}`);
		await this.app.vault.createBinary(audioPath, await blob.arrayBuffer());
		const note = await this.app.vault.create(
			normalizePath(`${this.settings.noteFolder}/${base}.md`),
			this.noteMarkdown(ts, audioPath),
		);
		this.lastNotePath = note.path;
		return { note, audioPath, base };
	}

	private noteMarkdown(ts: moment.Moment, audioPath: string): string {
		const created = ts.format("YYYY-MM-DDTHH:mm");
		return [
			"---",
			"type: meeting",
			`created: ${created}`,
			`updated: ${created}`,
			"tags: [meeting]",
			"source: echo-meeting",
			"---",
			"",
			`# Meeting — ${ts.format("YYYY-MM-DD HH:mm")}`,
			"",
			"## Recording",
			`![[${audioPath}]]`,
			"",
			"## Transcript",
			"_Pending._",
			"",
			"## Conversation",
			"_Pending._",
			"",
			"## Summary",
			"_Pending._",
			"",
		].join("\n");
	}

	private async writeSection(note: TFile, heading: string, body: string) {
		await this.app.vault.process(note, (data) => this.replaceSection(data, heading, body));
	}

	private replaceSection(content: string, heading: string, body: string): string {
		const lines = content.split("\n");
		const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
		if (start === -1) return `${content.trimEnd()}\n\n## ${heading}\n${body}\n`;
		let end = lines.length;
		for (let i = start + 1; i < lines.length; i++) {
			if (/^#{1,2} /.test(lines[i])) {
				end = i;
				break;
			}
		}
		return [...lines.slice(0, start + 1), body, "", ...lines.slice(end)]
			.join("\n")
			.replace(/\n{3,}/g, "\n\n");
	}

	private sectionBody(content: string, heading: string): string {
		const lines = content.split("\n");
		const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
		if (start === -1) return "";
		let end = lines.length;
		for (let i = start + 1; i < lines.length; i++) {
			if (/^#{1,2} /.test(lines[i])) {
				end = i;
				break;
			}
		}
		return lines.slice(start + 1, end).join("\n").trim();
	}

	private async audioFromNote(note: TFile): Promise<{ blob: Blob; name: string }> {
		const data = await this.app.vault.read(note);
		const m = data.match(AUDIO_EMBED_RE);
		if (!m) throw new Error("no audio embed (![[...]]) found in note");
		const file = this.app.vault.getAbstractFileByPath(normalizePath(m[1]));
		if (!(file instanceof TFile)) throw new Error(`audio file not found: ${m[1]}`);
		return { blob: new Blob([await this.app.vault.readBinary(file)]), name: file.name };
	}

	/* -------------------------------------------------------------- */
	/* Teardown + misc helpers                                        */
	/* -------------------------------------------------------------- */

	private stopAudioGraph() {
		try {
			this.workletNode?.disconnect();
			this.srcNode?.disconnect();
		} catch {
			/* noop */
		}
	}

	private teardownRealtime() {
		this.stopAzure();
		this.stopAzureSystem();
		this.killEchoCapture();
		this.stopAudioGraph();
		this.workletNode = null;
		this.srcNode = null;
		if (this.audioCtx) {
			void this.audioCtx.close().catch(() => undefined);
			this.audioCtx = null;
		}
		if (this.ws) {
			try {
				this.ws.close();
			} catch {
				/* noop */
			}
			this.ws = null;
		}
	}

	/**
	 * Open the mic, and if a system device is configured, open it too and MIX
	 * both into one stream via Web Audio (so Echo hears you + the meeting).
	 * Single-source (mic only) returns the raw mic stream unchanged.
	 */
	private async buildInputStream(): Promise<MediaStream> {
		const micAudio: MediaTrackConstraints | boolean = this.settings.inputDeviceId
			? { deviceId: { exact: this.settings.inputDeviceId } }
			: true;
		this.micStream = await navigator.mediaDevices.getUserMedia({ audio: micAudio });

		if (!this.settings.systemDeviceId) {
			return this.micStream; // single source — unchanged behavior
		}

		// Dual source: mic + system, summed into one node.
		this.sysStream = await navigator.mediaDevices.getUserMedia({
			audio: { deviceId: { exact: this.settings.systemDeviceId } },
		});
		const ctx = new AudioContext({ sampleRate: STREAM_SAMPLE_RATE });
		this.mixCtx = ctx;
		const gain = ctx.createGain();
		ctx.createMediaStreamSource(this.micStream).connect(gain);
		ctx.createMediaStreamSource(this.sysStream).connect(gain);
		const dest = ctx.createMediaStreamDestination();
		gain.connect(dest);
		return dest.stream;
	}

	private teardownStream() {
		this.mediaStream?.getTracks().forEach((t) => t.stop());
		this.micStream?.getTracks().forEach((t) => t.stop());
		this.sysStream?.getTracks().forEach((t) => t.stop());
		this.mediaStream = null;
		this.micStream = null;
		this.sysStream = null;
		if (this.mixCtx) {
			void this.mixCtx.close().catch(() => undefined);
			this.mixCtx = null;
		}
		this.recorder = null;
		this.chunks = [];
	}

	private delay(ms: number): Promise<void> {
		return new Promise((r) => window.setTimeout(r, ms));
	}

	private pluginDir(): string {
		const adapter = this.app.vault.adapter;
		const base = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
		return `${base}/${this.manifest.dir ?? ".obsidian/plugins/echo-meeting"}`;
	}

	private basename(p: string): string {
		return p.split("/").pop() ?? p;
	}

	private msg(err: unknown): string {
		return err instanceof Error ? err.message : String(err);
	}

	private pickMimeType(): string | null {
		const prefs = [
			"audio/webm;codecs=opus",
			"audio/webm",
			"audio/ogg;codecs=opus",
			"audio/mp4",
		];
		for (const m of prefs) {
			if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
		}
		return null;
	}

	private extFor(mime: string): string {
		if (mime.includes("webm")) return "webm";
		if (mime.includes("ogg")) return "ogg";
		if (mime.includes("mp4")) return "m4a";
		return "bin";
	}

	private async ensureFolder(folder: string) {
		const path = normalizePath(folder);
		if (!path || path === "/") return;
		if (this.app.vault.getAbstractFileByPath(path)) return;
		await this.app.vault.createFolder(path).catch(() => undefined);
	}

	private async openNote(file: TFile) {
		await this.app.workspace.getLeaf(false).openFile(file);
	}

	private startTimer() {
		this.stopTimer();
		this.timerId = window.setInterval(() => this.renderStatus(), 1000);
		this.registerInterval(this.timerId);
	}

	private stopTimer() {
		if (this.timerId !== null) {
			window.clearInterval(this.timerId);
			this.timerId = null;
		}
	}

	private renderStatus() {
		this.updateView();
		if (!this.statusEl) return;
		if (!this.isRecording) {
			this.statusEl.setText("");
			return;
		}
		const sec = Math.round((Date.now() - this.startedAt) / 1000);
		let txt = `🔴 REC ${this.fmtDuration(sec)}`;
		if (this.activeMode === "realtime" && this.partial) {
			const p = this.partial.slice(-40);
			txt += `  …${p}`;
		}
		this.statusEl.setText(txt);
	}

	private fmtDuration(totalSec: number): string {
		const m = Math.floor(totalSec / 60);
		const s = totalSec % 60;
		return `${m}:${s.toString().padStart(2, "0")}`;
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

/* ------------------------------------------------------------------ */
/* Settings tab                                                        */
/* ------------------------------------------------------------------ */

class EchoSettingTab extends PluginSettingTab {
	plugin: EchoMeetingPlugin;

	constructor(app: App, plugin: EchoMeetingPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private text(
		name: string,
		desc: string,
		placeholder: string,
		get: () => string,
		set: (v: string) => void,
	) {
		new Setting(this.containerEl)
			.setName(name)
			.setDesc(desc)
			.addText((t) =>
				t
					.setPlaceholder(placeholder)
					.setValue(get())
					.onChange(async (v) => {
						set(v.trim());
						await this.plugin.saveSettings();
					}),
			);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;

		new Setting(containerEl)
			.setName("Mode")
			.setDesc("Batch = transcribe whole file on stop (large-v3, private). Realtime = live WS transcript (turbo) + re-transcribe on stop.")
			.addDropdown((d) =>
				d
					.addOption("batch", "Batch (whole file on stop)")
					.addOption("realtime", "Realtime (live WS stream)")
					.setValue(s.mode)
					.onChange(async (v) => {
						s.mode = v as Mode;
						await this.plugin.saveSettings();
					}),
			);

		// Input device picker — choose the mic, or a virtual/aggregate device
		// (e.g. BlackHole "Meeting Input") to capture online-meeting audio.
		new Setting(containerEl)
			.setName("Input device")
			.setDesc("Audio input to capture. Pick your mic, or an Aggregate Device (BlackHole) to grab online-meeting audio. Blank = system default.")
			.addDropdown((d) => {
				d.addOption("", "Default input");
				d.setValue(s.inputDeviceId);
				d.onChange(async (v) => {
					s.inputDeviceId = v;
					await this.plugin.saveSettings();
				});
				// Populate async (labels need mic permission, already granted).
				void navigator.mediaDevices
					.enumerateDevices()
					.then((devs) => {
						for (const dev of devs) {
							if (dev.kind === "audioinput") {
								d.addOption(dev.deviceId, dev.label || dev.deviceId.slice(0, 12));
							}
						}
						d.setValue(s.inputDeviceId);
					})
					.catch(() => undefined);
			});

		new Setting(containerEl)
			.setName("System audio (2nd source)")
			.setDesc("Optional. Pick BlackHole to MIX system/meeting audio with your mic, so Echo hears both sides. None = mic only.")
			.addDropdown((d) => {
				d.addOption("", "None (mic only)");
				d.setValue(s.systemDeviceId);
				d.onChange(async (v) => {
					s.systemDeviceId = v;
					await this.plugin.saveSettings();
				});
				void navigator.mediaDevices
					.enumerateDevices()
					.then((devs) => {
						for (const dev of devs) {
							if (dev.kind === "audioinput") {
								d.addOption(dev.deviceId, dev.label || dev.deviceId.slice(0, 12));
							}
						}
						d.setValue(s.systemDeviceId);
					})
					.catch(() => undefined);
			});

		containerEl.createEl("h3", { text: "Storage" });
		this.text("Note folder", "Where the meeting .md note is written.", "1-EVENT-SPACE/Meeting", () => s.noteFolder, (v) => (s.noteFolder = v));
		this.text("Audio folder", "Where the recorded audio file is written.", "_WorkSpace/AssetStore/Recordings", () => s.audioFolder, (v) => (s.audioFolder = v));
		this.text("File name prefix", "Used in file names: YYYY-MM-DD-HHmm-<prefix>.", "meeting", () => s.filePrefix, (v) => (s.filePrefix = v || "meeting"));

		containerEl.createEl("h3", { text: "Transcription (STT)" });
		new Setting(containerEl)
			.setName("Whole-file provider")
			.setDesc("Azure = Fast Transcription called directly with AZURE_SPEECH_KEY from env.sh (recommended). OpenAI = cloud Whisper. Realtime uses Azure direct when model = azure-direct.")
			.addDropdown((d) =>
				d
					.addOption("openai", "OpenAI (cloud)")
					.addOption("local", "Azure Speech (direct)")
					.setValue(s.sttProvider)
					.onChange(async (v) => {
						s.sttProvider = v as "openai" | "local";
						await this.plugin.saveSettings();
					}),
			);
		this.text("OpenAI model", "provider=OpenAI. Key read from env.sh, never stored here.", "whisper-1", () => s.openaiModel, (v) => (s.openaiModel = v || "whisper-1"));
		this.text("env.sh path", "Exports AZURE_SPEECH_KEY / AZURE_SPEECH_REGION (and OPENAI_API_KEY). Blank = <vault>/env.sh.", "<vault>/env.sh", () => s.envPath, (v) => (s.envPath = v));
		this.text("ffmpeg path", "Used to transcode recordings for Azure batch. Blank = auto-detect (/opt/homebrew/bin, /usr/local/bin).", "/opt/homebrew/bin/ffmpeg", () => s.ffmpegPath, (v) => (s.ffmpegPath = v));
		this.text("Batch endpoint (legacy)", "Ignored when provider = Azure Speech. Left blank by default.", "", () => s.sttUrl, (v) => (s.sttUrl = v));
		this.text("Batch model", "Model name for the OpenAI path.", "whisper-1", () => s.sttModel, (v) => (s.sttModel = v || "whisper-1"));
		this.text("Realtime endpoint (legacy)", "Only used when Realtime model ≠ azure-direct. Left blank by default.", "", () => s.sttStreamUrl, (v) => (s.sttStreamUrl = v));
		this.text("Realtime model", "azure-direct = Azure SDK, no relay (recommended). Other values need a Realtime endpoint.", "azure-direct", () => s.streamModel, (v) => (s.streamModel = v || "azure-direct"));

		new Setting(containerEl)
			.setName("System audio via EchoCapture (real-time, no BlackHole)")
			.setDesc("Capture the far-end (Teams/Zoom) with the native EchoCapture helper over WebSocket. Transcribed as a 2nd speaker (🔊). Run EchoCapture first.")
			.addToggle((t) =>
				t.setValue(s.systemViaWs).onChange(async (v) => {
					s.systemViaWs = v;
					await this.plugin.saveSettings();
				}),
			);
		this.text("EchoCapture WebSocket", "Address the EchoCapture helper streams on.", "ws://127.0.0.1:9123", () => s.systemWsUrl, (v) => (s.systemWsUrl = v || "ws://127.0.0.1:9123"));

		new Setting(containerEl)
			.setName("Auto-start EchoCapture (no terminal)")
			.setDesc("The plugin launches/kills the EchoCapture helper itself when system audio is used.")
			.addToggle((t) =>
				t.setValue(s.autoEchoCapture).onChange(async (v) => {
					s.autoEchoCapture = v;
					await this.plugin.saveSettings();
				}),
			);
		this.text("EchoCapture path", "Blank = ~/Desktop/EchoCapture/EchoCapture.app/Contents/MacOS/echo-capture", DEFAULT_ECHO_BIN, () => s.echoCapturePath, (v) => (s.echoCapturePath = v));

		new Setting(containerEl)
			.setName("Auto by output device (🎧 → EchoCapture, 🔈 → mic-only)")
			.setDesc("Detect headphones vs speakers on Start: headphones → capture the far end via EchoCapture; speakers → mic only (it already hears the room).")
			.addToggle((t) =>
				t.setValue(s.autoByOutput).onChange(async (v) => {
					s.autoByOutput = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Speaker diarization (split S1/S2…)")
			.setDesc("Azure tells different people apart within each channel (🎙️ S1 / S2, 🔊 S1 / S2). Realtime mode only.")
			.addToggle((t) =>
				t.setValue(s.diarize).onChange(async (v) => {
					s.diarize = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Re-transcribe after realtime")
			.setDesc("On stop, re-run the full recording through the batch (large-v3) endpoint for a high-quality final transcript.")
			.addToggle((t) =>
				t.setValue(s.reTranscribe).onChange(async (v) => {
					s.reTranscribe = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Auto-process after batch recording")
			.setDesc("Batch mode: transcribe + summarize automatically when a recording stops.")
			.addToggle((t) =>
				t.setValue(s.autoProcess).onChange(async (v) => {
					s.autoProcess = v;
					await this.plugin.saveSettings();
				}),
			);

		containerEl.createEl("h3", { text: "Summary (Claude OAuth)" });
		this.text("Summary model", "Claude via OAuth: opus | sonnet | haiku.", "opus", () => s.summaryModel, (v) => (s.summaryModel = v || "opus"));

		containerEl.createEl("h3", { text: "Advanced (optional overrides)" });
		this.text("Python path", "Blank = bundled venv.", "<plugin>/py/.venv/bin/python", () => s.pythonPath, (v) => (s.pythonPath = v));
		this.text("Summarizer script", "Blank = bundled echo_summarize.py.", "<plugin>/py/echo_summarize.py", () => s.scriptPath, (v) => (s.scriptPath = v));
	}
}

/* ------------------------------------------------------------------ */
/* Sidebar panel                                                       */
/* ------------------------------------------------------------------ */

const PHASE_LABEL: Record<Phase, string> = {
	idle: "⚪ Idle — ready",
	recording: "🔴 Recording",
	transcribing: "⏳ Transcribing…",
	summarizing: "⏳ Summarizing…",
	done: "✅ Done",
};

function fmtSec(total: number): string {
	const m = Math.floor(total / 60);
	const s = total % 60;
	return `${m}:${s.toString().padStart(2, "0")}`;
}

class EchoMeetingView extends ItemView {
	plugin: EchoMeetingPlugin;

	constructor(leaf: WorkspaceLeaf, plugin: EchoMeetingPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_ECHO;
	}
	getDisplayText(): string {
		return "Echo Meeting";
	}
	getIcon(): string {
		return ECHO_ICON;
	}

	async onOpen() {
		this.render();
	}
	async onClose() {
		/* nothing to clean up */
	}

	render() {
		const s = this.plugin.panelSnapshot();
		const c = this.containerEl.children[1] as HTMLElement;
		c.empty();
		c.addClass("echo-panel");

		c.createEl("h3", { text: "🎙️ Echo Meeting" });

		// Status (big)
		const label =
			s.phase === "recording"
				? `${PHASE_LABEL.recording}  ${fmtSec(s.seconds)}`
				: PHASE_LABEL[s.phase];
		c.createEl("div", { text: label, cls: "echo-status" });

		// Start / Stop
		const btn = c.createEl("button", {
			text: s.recording ? "⏹ Stop" : "▶ Start recording",
			cls: "mod-cta echo-btn",
		});
		btn.addEventListener("click", () => void this.plugin.toggleRecording());

		// Plan: what will be created + which models
		c.createEl("div", { text: s.recording ? "This session" : "What will be created", cls: "echo-label" });
		const cfg = c.createEl("div", { cls: "echo-cfg" });
		const row = (k: string, v: string) => {
			const r = cfg.createEl("div", { cls: "echo-row" });
			r.createEl("span", { text: k, cls: "echo-k" });
			r.createEl("span", { text: v, cls: "echo-v" });
		};
		row("Mode", s.mode === "realtime" ? "realtime (live)" : "batch (on stop)");
		row("Transcribe", `${s.stt}  ·  ${s.provider}`);
		row("Summary", `${s.summaryModel}  ·  OAuth Claude`);
		row("Note →", `${s.noteFolder}/`);
		row("Audio →", `${s.audioFolder}/`);

		// Live transcript
		c.createEl("div", { text: "Live transcript", cls: "echo-label" });
		const box = c.createEl("div", { cls: "echo-transcript" });
		box.setText(s.transcript || (s.recording ? "listening…" : "—"));
		// Auto-scroll to the latest line as the transcript grows.
		requestAnimationFrame(() => {
			box.scrollTop = box.scrollHeight;
		});

		// Open note
		if (s.notePath) {
			const open = c.createEl("a", { text: "▶ open meeting note", cls: "echo-open" });
			open.addEventListener("click", (e) => {
				e.preventDefault();
				const f = this.app.vault.getAbstractFileByPath(s.notePath);
				if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
			});
		}
	}
}
