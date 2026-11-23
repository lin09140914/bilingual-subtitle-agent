export { CaptureStateMachine } from './capture-state';
export { CaptureError, classifyCaptureError, formatCaptureDetail, type CaptureErrorKind } from './errors';
export { FrameChunker, type AudioFrame } from './frame-chunker';
export { FrameDispatcher, type FrameSubscriber } from './frame-dispatcher';
export { MockAudioSource, decodeWavPcm16Mono } from './mock-audio-source';
export { StreamingResampler } from './resample';
export { getTabStreamId } from './tab-capture-bg';
export { TabAudioSource, type TabAudioSourceDeps } from './tab-audio-source';
