import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { spawn } from 'child_process';

const SELECTED_SOUND_KEY = 'hearerror.selectedSound';
const DEFAULT_SOUND_FILE = 'default1.mp3';
const OUTPUT_CHANNEL_NAME = 'HearError';
const MIN_PLAY_INTERVAL_MS = 350;
const TERMINAL_LINE_DEDUPE_MS = 3000;
const TERMINAL_LINE_CACHE_LIMIT = 200;

type TriggerSource =
	| 'diagnostics'
	| 'terminal-shell-integration'
	| 'terminal-output-fallback';

export function activate(context: vscode.ExtensionContext): void {
	const output = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
	context.subscriptions.push(output);

	log(output, 'Activating extension');
	const provider = new HearErrorViewProvider(context, output);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider('hearerror.view', provider)
	);

	context.subscriptions.push(
		vscode.languages.onDidChangeDiagnostics(() => {
			provider.handleDiagnosticsChanged();
		})
	);

	context.subscriptions.push(
		vscode.window.onDidEndTerminalShellExecution((event) => {
			if (event.exitCode === undefined) {
				log(output, 'Terminal shell integration ended with unknown exit code.');
				return;
			}

			if (event.exitCode !== 0) {
				provider.handleTerminalFailureFromShellIntegration(event.exitCode);
			}
		})
	);

	context.subscriptions.push(
		vscode.window.registerTerminalLinkProvider({
			provideTerminalLinks(linkContext: vscode.TerminalLinkContext): vscode.ProviderResult<vscode.TerminalLink[]> {
				provider.handleTerminalOutputLine(linkContext.line);
				return [];
			},
			handleTerminalLink(): void {
				// No links are returned; this provider is used for fallback output inspection.
			}
		})
	);

	log(output, 'Extension activated');
}

class HearErrorViewProvider implements vscode.WebviewViewProvider {

	private _view?: vscode.WebviewView;
	private selectedSound: string;
	private lastPlayedAt: number = 0;
	private lastShellFailureAt: number = 0;
	private customSoundFileName?: string;
	private readonly recentTerminalErrorLines: Map<string, number> = new Map();
	private readonly customSoundCandidates: readonly string[] = ['custom.mp3', 'custom.wav'];

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly output: vscode.OutputChannel
	) {
		this.customSoundFileName = this.findCustomSoundFileName();
		this.selectedSound = this.loadSelectedSound();
		this.log(`Initial selected sound: ${this.selectedSound}`);
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this._view = webviewView;
		webviewView.onDidDispose(() => {
			this._view = undefined;
		});

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [
				vscode.Uri.joinPath(this.context.extensionUri, 'media'),
				this.context.globalStorageUri
			]
		};

		webviewView.webview.html = this.getHtml(webviewView.webview);
		this.log('Webview resolved');

		webviewView.webview.onDidReceiveMessage((message: { command: string; sound?: string }) => {
			if (message.command === 'selectSound' && message.sound) {
				if (!this.isSoundAvailable(message.sound)) {
					this.log(`Ignoring unavailable sound selection: ${message.sound}`);
					return;
				}
				this.setSelectedSound(message.sound);
			}

			if (message.command === 'uploadSound') {
				void this.uploadCustomSound();
			}
		});
	}

	handleDiagnosticsChanged(): void {
		const diagnostics = vscode.languages.getDiagnostics();
		const hasError = diagnostics.some(([, diag]) =>
			diag.some((d) => d.severity === vscode.DiagnosticSeverity.Error)
		);

		if (!hasError) {
			return;
		}

		this.playSelectedSound('diagnostics', 'Active diagnostics include errors.');
	}

	handleTerminalFailureFromShellIntegration(exitCode: number): void {
		this.lastShellFailureAt = Date.now();
		this.playSelectedSound(
			'terminal-shell-integration',
			`Terminal command failed with exit code ${exitCode}.`
		);
	}

	handleTerminalOutputLine(line: string): void {
		const normalizedLine = this.normalizeTerminalLine(line);
		if (!normalizedLine || !this.looksLikeTerminalError(normalizedLine)) {
			return;
		}

		if (Date.now() - this.lastShellFailureAt < 1200) {
			return;
		}

		const now = Date.now();
		const lastSeen = this.recentTerminalErrorLines.get(normalizedLine);
		if (lastSeen && now - lastSeen < TERMINAL_LINE_DEDUPE_MS) {
			return;
		}

		this.recentTerminalErrorLines.set(normalizedLine, now);
		if (this.recentTerminalErrorLines.size > TERMINAL_LINE_CACHE_LIMIT) {
			const cutoff = now - TERMINAL_LINE_DEDUPE_MS;
			for (const [text, timestamp] of this.recentTerminalErrorLines) {
				if (timestamp < cutoff) {
					this.recentTerminalErrorLines.delete(text);
				}
			}
		}

		this.playSelectedSound(
			'terminal-output-fallback',
			`Detected terminal error output: ${normalizedLine.slice(0, 160)}`
		);
	}

	private playSelectedSound(source: TriggerSource, reason: string): void {
		const now = Date.now();
		if (now - this.lastPlayedAt < MIN_PLAY_INTERVAL_MS) {
			this.log(`Suppressed duplicate sound (${source}).`);
			return;
		}

		this.lastPlayedAt = now;

		if (!this.isSoundAvailable(this.selectedSound)) {
			this.log(`Selected sound missing: ${this.selectedSound}. Falling back to ${DEFAULT_SOUND_FILE}.`);
			this.setSelectedSound(DEFAULT_SOUND_FILE);
		}

		this.log(`Trigger source: ${source}. ${reason}`);

		if (this._view?.visible) {
			this.log(`Playback route: webview (${this.selectedSound})`);
			this.playSoundInWebview();
			return;
		}

		const soundPath = this.resolveSoundPath(this.selectedSound);
		this.log(`Playback route: system (${soundPath})`);
		this.playSoundWithSystemPlayer(soundPath);
	}

	private playSoundInWebview(): void {
		if (!this._view) {
			return;
		}

		const soundUri = this._view.webview.asWebviewUri(vscode.Uri.file(this.resolveSoundPath(this.selectedSound)));
		void this._view.webview.postMessage({
			command: 'play',
			sound: soundUri.toString()
		});
	}

	private playSoundWithSystemPlayer(soundPath: string): void {
		if (process.platform === 'win32') {
			const escapedPath = soundPath.replace(/'/g, "''");
			const script = `
$ErrorActionPreference = 'Stop'
$path = '${escapedPath}'
Add-Type -AssemblyName presentationCore
$player = New-Object System.Windows.Media.MediaPlayer
$player.Open((New-Object System.Uri($path)))
$wait = [System.Diagnostics.Stopwatch]::StartNew()
while (-not $player.NaturalDuration.HasTimeSpan -and $wait.ElapsedMilliseconds -lt 2000) {
	Start-Sleep -Milliseconds 50
}
$player.Play()
if ($player.NaturalDuration.HasTimeSpan) {
	$duration = [int]$player.NaturalDuration.TimeSpan.TotalMilliseconds + 200
} else {
	$duration = 1500
}
if ($duration -gt 15000) {
	$duration = 15000
}
if ($duration -lt 400) {
	$duration = 400
}
Start-Sleep -Milliseconds $duration
$player.Stop()
$player.Close()
`;
			const encodedScript = Buffer.from(script, 'utf16le').toString('base64');

			this.runCommandWithFallback(
				'powershell.exe',
				[
					'-NoProfile',
					'-NonInteractive',
					'-ExecutionPolicy',
					'Bypass',
					'-STA',
					'-EncodedCommand',
					encodedScript
				],
				'Windows MediaPlayer',
				() => {
					this.log('Falling back to Windows system sound.');
					this.runCommand(
						'powershell.exe',
						[
							'-NoProfile',
							'-NonInteractive',
							'-Command',
							'[System.Media.SystemSounds]::Exclamation.Play()'
						],
						'Windows SystemSounds'
					);
				}
			);
			return;
		}

		if (process.platform === 'darwin') {
			this.runCommand('afplay', [soundPath], 'macOS afplay');
			return;
		}

		this.runCommandWithFallback(
			'paplay',
			[soundPath],
			'Linux paplay',
			() => {
				this.log('Falling back to Linux aplay.');
				this.runCommand('aplay', [soundPath], 'Linux aplay');
			}
		);
	}

	private runCommandWithFallback(
		command: string,
		args: readonly string[],
		label: string,
		fallback: () => void
	): void {
		this.runCommand(command, args, label, () => {
			fallback();
		});
	}

	private runCommand(
		command: string,
		args: readonly string[],
		label: string,
		onFailure?: () => void
	): void {
		const child = spawn(command, args, {
			windowsHide: true,
			stdio: ['ignore', 'ignore', 'pipe']
		});

		let stderr = '';
		child.stderr.on('data', (chunk) => {
			stderr += chunk.toString();
			if (stderr.length > 4000) {
				stderr = stderr.slice(-4000);
			}
		});

		child.on('error', (error) => {
			this.log(`Playback failure (${label}): ${error.message}`);
			onFailure?.();
		});

		child.on('close', (code) => {
			if (code === 0) {
				return;
			}

			const stderrMessage = stderr.trim();
			if (stderrMessage) {
				this.log(`Playback failure (${label}) code=${code}: ${stderrMessage}`);
			} else {
				this.log(`Playback failure (${label}) code=${code}.`);
			}
			onFailure?.();
		});
	}

	private resolveSoundPath(fileName: string): string {
		if (this.customSoundCandidates.includes(fileName)) {
			return path.join(this.context.globalStorageUri.fsPath, fileName);
		}

		return path.join(this.context.extensionPath, 'media', fileName);
	}

	private isSoundAvailable(fileName: string): boolean {
		return fs.existsSync(this.resolveSoundPath(fileName));
	}

	private setSelectedSound(fileName: string): void {
		this.selectedSound = fileName;
		this.log(`Selected sound changed to ${fileName}`);
		void this.context.globalState.update(SELECTED_SOUND_KEY, fileName);
	}

	private loadSelectedSound(): string {
		const savedSound = this.context.globalState.get<string>(SELECTED_SOUND_KEY);
		if (savedSound && this.isSoundAvailable(savedSound)) {
			return savedSound;
		}

		return DEFAULT_SOUND_FILE;
	}

	private normalizeTerminalLine(line: string): string {
		return line.replace(/\s+/g, ' ').trim().toLowerCase();
	}

	private looksLikeTerminalError(normalizedLine: string): boolean {
		return (
			normalizedLine.includes('commandnotfoundexception') ||
			normalizedLine.includes('is not recognized as the name of') ||
			normalizedLine.includes('command not found') ||
			normalizedLine.includes('no such file or directory') ||
			normalizedLine.includes('fullyqualifiederrorid')
		);
	}

	private ensureCustomStorageDir(): void {
		fs.mkdirSync(this.context.globalStorageUri.fsPath, { recursive: true });
	}

	private findCustomSoundFileName(): string | undefined {
		for (const candidate of this.customSoundCandidates) {
			const currentPath = path.join(this.context.globalStorageUri.fsPath, candidate);
			if (fs.existsSync(currentPath)) {
				return candidate;
			}
		}

		// Legacy migration: older versions stored custom files inside extension/media.
		for (const candidate of this.customSoundCandidates) {
			const legacyPath = path.join(this.context.extensionPath, 'media', candidate);
			if (!fs.existsSync(legacyPath)) {
				continue;
			}

			try {
				this.ensureCustomStorageDir();
				const migratedPath = path.join(this.context.globalStorageUri.fsPath, candidate);
				fs.copyFileSync(legacyPath, migratedPath);
				this.log(`Migrated legacy custom sound to global storage: ${candidate}`);
				return candidate;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.log(`Failed to migrate legacy custom sound ${candidate}: ${message}`);
			}
		}

		return undefined;
	}

	async uploadCustomSound(): Promise<void> {
		const file = await vscode.window.showOpenDialog({
			canSelectFiles: true,
			filters: { Audio: ['mp3', 'wav'] }
		});

		if (!file) {
			return;
		}

		const sourcePath = file[0].fsPath;
		const extension = path.extname(sourcePath).toLowerCase();
		if (extension !== '.mp3' && extension !== '.wav') {
			void vscode.window.showErrorMessage('Only MP3 and WAV files are supported.');
			return;
		}

		try {
			this.ensureCustomStorageDir();

			const customFileName = `custom${extension}`;
			const destinationPath = path.join(this.context.globalStorageUri.fsPath, customFileName);

			for (const candidate of this.customSoundCandidates) {
				if (candidate === customFileName) {
					continue;
				}

				const stalePath = path.join(this.context.globalStorageUri.fsPath, candidate);
				if (fs.existsSync(stalePath)) {
					fs.unlinkSync(stalePath);
				}
			}

			fs.copyFileSync(sourcePath, destinationPath);

			this.customSoundFileName = customFileName;
			this.setSelectedSound(customFileName);
			this.log(`Custom sound uploaded: ${customFileName}`);

			if (this._view) {
				const customSoundUri = this.getSoundUri(this._view.webview, customFileName);
				void this._view.webview.postMessage({
					command: 'customSoundReady',
					fileName: customFileName,
					sound: customSoundUri
				});
			}

			void vscode.window.showInformationMessage('Custom sound added!');
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.log(`Custom sound upload failed: ${message}`);
			void vscode.window.showErrorMessage('Unable to add custom sound.');
		}
	}

	private getHtml(webview: vscode.Webview): string {
		const default1Uri = this.getSoundUri(webview, 'default1.mp3');
		const default2Uri = this.getSoundUri(webview, 'default2.mp3');
		const initialSelectedSound = JSON.stringify(this.selectedSound);
		const initialCustomSound = this.customSoundFileName
			? JSON.stringify({
				fileName: this.customSoundFileName,
				uri: this.getSoundUri(webview, this.customSoundFileName)
			})
			: 'null';

		return `
        <!DOCTYPE html>
        <html>
        <body>
            <h3>Select Sound</h3>

            <button onclick="select('default1.mp3')">Default 1</button>
            <button onclick="select('default2.mp3')">Default 2</button>
            <button id="customSoundButton" disabled>Custom</button>
            <button onclick="testSelected()">Test Sound</button>

            <hr/>
            <button onclick="upload()">Upload Custom Sound</button>

            <audio id="player"></audio>

            <script>
                const vscode = acquireVsCodeApi();
                const player = document.getElementById("player");
                const customSoundButton = document.getElementById("customSoundButton");
                let selected = ${initialSelectedSound};
                const soundMap = {
                    "default1.mp3": "${default1Uri}",
                    "default2.mp3": "${default2Uri}"
                };
                const initialCustomSound = ${initialCustomSound};

                function select(sound) {
                    selected = sound;
                    vscode.postMessage({ command: "selectSound", sound });
                    playFromMap(sound);
                }

                function upload() {
                    vscode.postMessage({ command: "uploadSound" });
                }

                function testSelected() {
                    playFromMap(selected);
                }

                function playFromMap(sound) {
                    const uri = soundMap[sound];
                    if (!uri) {
                        return;
                    }
                    player.src = uri;
                    player.currentTime = 0;
                    player.play().catch(() => {});
                }

                function registerCustomSound(fileName, uri) {
                    soundMap[fileName] = uri;
                    customSoundButton.disabled = false;
                    customSoundButton.onclick = () => select(fileName);
                    customSoundButton.textContent = "Custom (" + fileName + ")";
                }

                if (initialCustomSound) {
                    registerCustomSound(initialCustomSound.fileName, initialCustomSound.uri);
                }

                window.addEventListener("message", event => {
                    if (event.data.command === "play") {
                        player.src = event.data.sound;
                        player.currentTime = 0;
                        player.play().catch(() => {});
                    }
                    if (event.data.command === "customSoundReady") {
                        registerCustomSound(event.data.fileName, event.data.sound);
                        select(event.data.fileName);
                    }
                });
            </script>
        </body>
        </html>
        `;
	}

	private getSoundUri(webview: vscode.Webview, fileName: string): string {
		return webview.asWebviewUri(vscode.Uri.file(this.resolveSoundPath(fileName))).toString();
	}

	private log(message: string): void {
		log(this.output, message);
	}
}

function log(output: vscode.OutputChannel, message: string): void {
	output.appendLine(`[${new Date().toISOString()}] ${message}`);
}

export function deactivate(): void {}
