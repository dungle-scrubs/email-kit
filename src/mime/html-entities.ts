/**
 * HTML character-reference decoding: every named entity (the WHATWG
 * table) and every numeric one (decimal and hex), in one pass. A name
 * the table lacks, and a numeric reference outside Unicode or in the
 * surrogate range, stays as written.
 */

import { characterEntities } from "character-entities";

function codePoint(value: number, entity: string): string {
  return Number.isInteger(value) &&
    value > 0 &&
    value <= 0x10ffff &&
    !(value >= 0xd800 && value <= 0xdfff)
    ? String.fromCodePoint(value)
    : entity;
}

/** Decode every HTML character reference `text` carries, in one pass. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:([A-Za-z][A-Za-z0-9]{1,31})|#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6}));/g,
    (entity, name: string | undefined, decimal: string | undefined, hex: string | undefined) => {
      if (name !== undefined) {
        return Object.hasOwn(characterEntities, name)
          ? (characterEntities[name] ?? entity)
          : entity;
      }
      if (decimal !== undefined) return codePoint(Number(decimal), entity);
      return codePoint(Number.parseInt(hex ?? "", 16), entity);
    },
  );
}
