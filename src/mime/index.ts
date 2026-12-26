export { decodeHtmlEntities } from "./html-entities.ts";
export type {
  AuthResult,
  CalendarPart,
  MimeStructure,
  TextPart,
  TextParts,
} from "./parts.ts";
export {
  buildSnippet,
  decodePart,
  formatAddress,
  formatAddresses,
  htmlToText,
  isCalendarInvite,
  parseListId,
  parseSignals,
  pickCalendarPart,
  pickTextPart,
  pickTextParts,
  SNIPPET_MAX,
  stripHtmlInert,
} from "./parts.ts";
