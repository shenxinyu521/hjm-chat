import {
  AgentWsFrameSchema, ClientWsFrameSchema, MessageBlocksSchema, RichBlockSchema,
  type AgentWsFrame, type ClientWsFrame, type MessageBlocks, type RichBlock,
} from "./generated.js";

export * from "./generated.js";
export type Envelope = ClientWsFrame | AgentWsFrame;

export function parseMessageBlocks(input: unknown): MessageBlocks {
  return MessageBlocksSchema.parse(input);
}

export function isRichBlock(input: unknown): input is RichBlock {
  return RichBlockSchema.safeParse(input).success;
}

export function parseClientWsFrame(input: unknown): ClientWsFrame {
  return ClientWsFrameSchema.parse(input);
}

export function parseAgentWsFrame(input: unknown): AgentWsFrame {
  return AgentWsFrameSchema.parse(input);
}
