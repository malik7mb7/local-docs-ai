// local-docs-ai: ask questions about your own documents, fully on your machine.

export { ask, buildMessages, parseReply, looksLikeInjection, formatLocation, MESSAGES, NOT_FOUND_TOKEN } from "./answer.js";
export { buildIndex, loadIndex, saveIndex, collectFiles, isSecretName, DEFAULT_INDEX_DIR } from "./index-store.js";
export { search } from "./search.js";
export { chunkParagraphs } from "./chunk.js";
export { extractFile, decodeText, SkipError } from "./extract.js";
export { embed, chat, listModels, prefixesFor, DEFAULT_URLS, PROVIDERS } from "./models.js";
export { checkUrl, verifyUrl, classifyAddress, LocalOnlyError } from "./net.js";
export { createApp, checkBinding, DEFAULT_PORT } from "./server.js";
export { terms, detectLanguage, safeText } from "./text.js";
