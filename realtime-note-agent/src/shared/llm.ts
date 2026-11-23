// src/shared/llm.ts — Track C 實作（契約逐字取自規格第 4 節）
export interface LLMRequest {
  system: string;
  user: string;
  jsonSchema?: object;
  signal?: AbortSignal;
}
export interface LLMResponse {
  text: string;
  tokensIn?: number;
  tokensOut?: number;
}
export interface LLMProvider {
  readonly name: string;
  generate(req: LLMRequest): Promise<LLMResponse>;
}
