declare module "@met4citizen/talkinghead" {
  export class TalkingHead {
    constructor(node: HTMLElement, opt?: Record<string, unknown>);
    showAvatar(avatar: Record<string, unknown>, onProgress?: (ev: ProgressEvent) => void): Promise<void>;
    setMood(mood: string): void;
    lookAtCamera(ms: number): void;
    lookAhead(ms: number): void;
    speakAudio(audio: Record<string, unknown>, opt?: Record<string, unknown>): void;
    stopSpeaking(): void;
    start(): void;
    stop(): void;
    setView(view: string, opt?: Record<string, unknown>): void;
    readonly mtAvatar?: Record<string, { realtime?: number; system?: number; [k: string]: unknown }>;
    readonly renderer?: {
      domElement: HTMLCanvasElement;
      dispose: () => void;
      getContext: () => WebGLRenderingContext | WebGL2RenderingContext;
    };
  }
}

declare module "@met4citizen/headaudio/modules/headaudio.mjs" {
  export class HeadAudio {
    constructor(ctx: AudioContext, opt?: Record<string, unknown>);
    loadModel(url: string): Promise<void>;
    update(dt: number): void;
  }
}
