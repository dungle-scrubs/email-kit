/**
 * The text without the earlier mail quoted below it: the closing run of ">"
 * lines, and the "On <date> <name> wrote:" line that introduces it. Quotes that have an
 * answer under them stay, and so does a message that is nothing but a quote.
 */
export function withoutQuotedTail(text: string): string {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const whole = lines.join("\n").trimEnd();
  const last = lines.findLastIndex((line) => !/^\s*(>|$)/.test(line));
  const above = lines.slice(0, last + 1);
  if (above.join("\n").trimEnd() === whole) return whole;
  // A mail program may wrap the introduction, but never puts a blank line in it.
  const start = above.findLastIndex((line) => /^\s*(On\b|$)/.test(line));
  const introduction = above.slice(start).join(" ").trim();
  // It names a date or an address. "On review, I agree with what you wrote:" does not.
  // Three tests, because one pattern for all of it takes quadratic time on crafted mail.
  const introduced =
    /^On\b/.test(introduction) &&
    /\bwrote:$/.test(introduction) &&
    /\b20\d\d\b|@/.test(introduction);
  return (introduced ? above.slice(0, start) : above).join("\n").trimEnd() || whole;
}
