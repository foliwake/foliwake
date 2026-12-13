// The two text codecs of the platform (browsers and Node have both). Declared here so that the package
// compiles without the DOM or Node type libraries and cannot use any other platform API by accident.

interface TextDecoderOptions {
  fatal?: boolean;
  ignoreBOM?: boolean;
}

declare class TextDecoder {
  constructor(label?: string, options?: TextDecoderOptions);
  decode(input?: Uint8Array): string;
}

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
