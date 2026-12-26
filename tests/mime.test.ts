import assert from "node:assert/strict";
import { test } from "vitest";
import {
  buildSnippet,
  decodePart,
  formatAddress,
  htmlToText,
  isCalendarInvite,
  parseListId,
  parseSignals,
  pickTextPart,
  SNIPPET_MAX,
} from "../src/mime/index.ts";

/**
 * The MIME helpers are pure functions; these tests pin their behavior with
 * concrete inputs so the session adapter and the classifier prompt both
 * rest on known shapes.
 */

test("pickTextPart prefers text/plain over text/html in a multipart alternative", () => {
  const structure = {
    childNodes: [
      { part: "1", type: "text/plain" },
      { part: "2", type: "text/html" },
    ],
    type: "multipart/alternative",
  };
  const part = pickTextPart(structure);
  assert.equal(part?.id, "1");
});

test("pickTextPart skips an empty plain part and selects non-empty html", () => {
  const part = pickTextPart({
    childNodes: [
      { part: "1", size: 0, type: "text/plain" },
      { part: "2", size: 100, type: "text/html" },
    ],
    type: "multipart/alternative",
  });
  assert.equal(part?.id, "2");
  assert.equal(part?.kind, "html");
});

test("pickTextPart falls back to html when no plain part exists", () => {
  const structure = {
    childNodes: [
      { disposition: "attachment", part: "1", type: "application/pdf" },
      { part: "2", type: "text/html" },
    ],
    type: "multipart/mixed",
  };
  const part = pickTextPart(structure);
  assert.equal(part?.id, "2");
});

test("pickTextPart numbers unnumbered leaves by position and skips attachments", () => {
  const structure = {
    childNodes: [
      {
        childNodes: [
          { disposition: "attachment", part: "1.1", type: "image/png" },
          { encoding: "quoted-printable", part: "1.2", type: "text/plain" },
        ],
        type: "multipart/mixed",
      },
    ],
    type: "multipart/mixed",
  };
  const part = pickTextPart(structure);
  assert.equal(part?.id, "1.2");
  assert.equal(part?.encoding, "quoted-printable");
});

test("pickTextPart returns null for a message with no text leaf", () => {
  const structure = {
    childNodes: [{ disposition: "attachment", part: "1", type: "application/pdf" }],
    type: "multipart/mixed",
  };
  assert.equal(pickTextPart(structure), null);
});

test("pickTextPart considers unknown sizes and prefers a non-empty plain leaf", () => {
  for (const size of [{}, { size: 1 }]) {
    assert.deepEqual(
      pickTextPart({
        type: "multipart/alternative",
        childNodes: [
          { type: "text/html", part: "1", size: 100 },
          { type: "text/plain", part: "2", ...size },
        ],
      }),
      { id: "2", encoding: undefined, kind: "plain" },
    );
  }
  assert.equal(pickTextPart({ type: "text/html", part: "1" })?.kind, "html");
  assert.equal(pickTextPart({ type: "text/plain", size: 0 }), null);
  assert.equal(pickTextPart({ type: "text/html", size: 0 }), null);
  assert.equal(
    pickTextPart({
      type: "multipart/mixed",
      childNodes: [{ type: "text/calendar" }, { type: "text/html", part: "2", size: 1 }],
    })?.id,
    "2",
  );
});

test("decodePart: base64, quoted-printable, and raw encodings", () => {
  const base64 = decodePart(Buffer.from("SGVsbG8gY29kZSA0NDg=", "ascii"), "base64");
  assert.equal(base64, "Hello code 448");
  // =48=65=6C=6C=6F with a soft break in the middle
  const qp = decodePart(Buffer.from("Hel=\r\nlo w=6Frld", "ascii"), "quoted-printable");
  assert.equal(qp, "Hello world");
  const raw = decodePart(Buffer.from("plain bytes", "utf8"), "7BIT");
  assert.equal(raw, "plain bytes");
});

test("decodePart: quoted-printable trims trailing whitespace per RFC", () => {
  const qp = decodePart(Buffer.from("code =3D 448102=09", "ascii"), "quoted-printable");
  assert.equal(qp, "code = 448102\t");
});

test("htmlToText strips scripts, tags, and entities", () => {
  const html = `<html><body><style>a{}</style><p>Your code is</p><br><b>448102</b>&nbsp;&amp;&amp;<script>x()</script></body></html>`;
  assert.equal(buildSnippet(htmlToText(html)), "Your code is 448102 &&");
  const noTags = htmlToText("plain <i>text</i> only");
  assert.equal(noTags, "plain  text  only");
});

test("htmlToText keeps an out-of-range numeric character reference as written instead of throwing", () => {
  // A message carrying `&#1114112;` (past U+10FFFF) must still render:
  // the shared decoder's rule applies - an invalid reference stays as
  // written, never a RangeError that sinks the whole account.
  assert.equal(htmlToText("Your code &#1114112; is 482913"), "Your code &#1114112; is 482913");
  assert.equal(htmlToText("Your code &#x110000; is 482913"), "Your code &#x110000; is 482913");
});

test("htmlToText strips closed and truncated head, style, script, and comment blocks", () => {
  // A truncated style or script strips to end of input (anything
  // after an unclosed one is inside it); a truncated head does not:
  // its strip ends at `</head>` or the first `<body`, so a head the
  // sender never closed cannot swallow the body that follows.
  for (const block of ["style", "script"]) {
    assert.equal(buildSnippet(htmlToText(`<p>Visible</p><${block}>hidden`)), "Visible");
    assert.equal(buildSnippet(htmlToText(`<p>Visible</p><${block}`)), "Visible");
  }
  assert.equal(
    buildSnippet(htmlToText(`<p>Visible</p><head>hidden</head><p>After</p>`)),
    "Visible After",
  );
  assert.equal(
    buildSnippet(htmlToText(`<p>Visible</p><head>hidden<body><p>After</p>`)),
    "Visible After",
  );
  assert.equal(
    buildSnippet(htmlToText(`<p>Visible</p><head>hidden`)),
    "Visible hidden",
    "a head with no `</head>` and no `<body` never strips to end of input",
  );
  // A `<head` start tag the document never closed leaves its literal
  // behind (htmlToText strips complete tags only); nothing after it is
  // swallowed, which is what the new rule guarantees.
  assert.equal(buildSnippet(htmlToText(`<p>Visible</p><head`)), "Visible <head");
  for (const block of ["style", "script", "head"]) {
    assert.equal(buildSnippet(htmlToText(`<${block}>hidden</${block}><p>Visible</p>`)), "Visible");
  }
  assert.equal(buildSnippet(htmlToText("Visible<!-- hidden")), "Visible");
  assert.equal(buildSnippet(htmlToText("Before<!-- <style>hidden -->After")), "Before After");
});

test("buildSnippet collapses whitespace and caps at SNIPPET_MAX", () => {
  const long = `line one\n\n   line\ttwo ${"x".repeat(2000)}`;
  const snippet = buildSnippet(long);
  assert.ok(snippet.length <= SNIPPET_MAX);
  assert.ok(snippet.startsWith("line one line two xxx"));
  assert.ok(!snippet.includes("\n"));
});

test("formatAddress renders name form and bare form, null when absent", () => {
  assert.equal(formatAddress({ address: "a@b.c", name: "Ann" }), "Ann <a@b.c>");
  assert.equal(formatAddress({ address: "a@b.c" }), "a@b.c");
  assert.equal(formatAddress(undefined), null);
  assert.equal(formatAddress({}), null);
});

test("parseListId extracts the value from a fetched header block", () => {
  assert.equal(parseListId("List-Id: <dev.lists.example.com>\r\n"), "<dev.lists.example.com>");
  assert.equal(parseListId("other: x\r\nlist-id:  <a.b>\r\n"), "<a.b>");
  assert.equal(parseListId(""), null);
  assert.equal(parseListId("Subject: no list id here\r\n"), null);
});

test("parseSignals unfolds authentication headers and reads only the provider run", () => {
  assert.deepEqual(parseSignals("Authentication-Results: provider.example;\r\n\tDMARC=PASS\r\n"), {
    auth: "pass",
    bulk: false,
  });
  assert.deepEqual(
    parseSignals(
      "Authentication-Results: provider.example; dmarc=fail\r\n" +
        "Authentication-Results: sender.example; dmarc=pass\r\n",
    ),
    { auth: "fail", bulk: false },
  );
  assert.equal(
    parseSignals(
      "Authentication-Results: provider.example; spf=pass\n" +
        "Authentication-Results: sender.example; dmarc=pass\n",
    ).auth,
    "unknown",
  );
  assert.equal(
    parseSignals("Authentication-Results: provider.example;\n dmarc=fail\n").auth,
    "fail",
  );
});

test("parseSignals finds DMARC anywhere in the provider's top run of headers", () => {
  // Fastmail shape: several headers under one authserv-id, DMARC not first.
  assert.equal(
    parseSignals(
      "Authentication-Results: mx.provider.example; x-csa=none\r\n" +
        "Authentication-Results: mx.provider.example; dkim=pass\r\n" +
        "Authentication-Results: mx.provider.example; dmarc=pass policy.published-domain-policy=reject\r\n",
    ).auth,
    "pass",
  );
  // iCloud shape: one header per verifier, all under the provider's domain.
  assert.equal(
    parseSignals(
      "Authentication-Results: bimi.provider.example; bimi=skipped\r\n" +
        "Authentication-Results: dmarc.provider.example; dmarc=pass header.from=sender.example\r\n" +
        "Authentication-Results: dkim-verifier.provider.example; dkim=pass\r\n",
    ).auth,
    "pass",
  );
  // A pass inside the run cannot mask a fail inside the run.
  assert.equal(
    parseSignals(
      "Authentication-Results: a.provider.example; dmarc=pass\r\n" +
        "Authentication-Results: b.provider.example; dmarc=fail\r\n",
    ).auth,
    "fail",
  );
  // Results below the run (another domain, then the provider's again) never count.
  assert.equal(
    parseSignals(
      "Authentication-Results: mx.provider.example; spf=pass\r\n" +
        "Authentication-Results: relay.example; dmarc=fail\r\n" +
        "Authentication-Results: mx.provider.example; dmarc=pass\r\n",
    ).auth,
    "unknown",
  );
});

test("parseSignals ignores dmarc= text the sender controls", () => {
  assert.equal(
    parseSignals(
      "Authentication-Results: mx.provider.example; spf=pass smtp.mailfrom=dmarc=pass@evil.test\r\n" +
        "Authentication-Results: mx.provider.example; dkim=none (helo=dmarc=pass) header.d=evil.test\r\n" +
        "Authentication-Results: mx.provider.example; dmarc=none header.from=evil.test\r\n",
    ).auth,
    "unknown",
  );
  // Nested comments are removed innermost first.
  assert.equal(
    parseSignals("Authentication-Results: mx.provider.example; spf=none (a (b) ; dmarc=pass)\r\n")
      .auth,
    "unknown",
  );
});

test("parseSignals needs every DMARC result in the run to pass", () => {
  assert.equal(
    parseSignals(
      "Authentication-Results: mx.provider.example; dmarc=none\r\n" +
        "Authentication-Results: mx.provider.example; dmarc=pass\r\n",
    ).auth,
    "unknown",
  );
});

test("parseSignals ignores a same-domain result below a Received line", () => {
  assert.equal(
    parseSignals(
      "Received: from mx.provider.example by inbound.provider.example\r\n" +
        "Authentication-Results: mx.provider.example; spf=pass\r\n" +
        "Received: from relay.evil.test by mx.provider.example\r\n" +
        "Authentication-Results: mx.provider.example; dmarc=pass\r\n",
    ).auth,
    "unknown",
  );
  assert.equal(
    parseSignals(
      "Authentication-Results: mx.provider.example; dmarc=pass\r\n" +
        "Received: from relay.evil.test by mx.provider.example\r\n" +
        "Authentication-Results: mx.provider.example; dmarc=fail\r\n",
    ).auth,
    "pass",
  );
});

test("parseSignals reads the Fastmail and iCloud header shapes as pass", () => {
  // Fastmail: four headers under one authserv-id, DMARC third.
  assert.equal(
    parseSignals(
      "Received: from mx1.provider.example by store.provider.example\r\n" +
        "Authentication-Results: mx1.provider.example; x-csa=none\r\n" +
        "Authentication-Results: mx1.provider.example; dkim=pass (2048-bit rsa key) header.d=sender.example\r\n" +
        "Authentication-Results: mx1.provider.example; dmarc=pass policy.published-domain-policy=reject header.from=sender.example\r\n" +
        "Authentication-Results: mx1.provider.example; spf=pass smtp.mailfrom=bounce@sender.example\r\n" +
        "Received: from out.sender.example by mx1.provider.example\r\n",
    ).auth,
    "pass",
  );
  // iCloud: five headers across *.provider.example ids.
  assert.equal(
    parseSignals(
      "Received: from mx.provider.example by store.provider.example\r\n" +
        "Authentication-Results: bimi.provider.example; bimi=skipped reason=insecure\r\n" +
        "Authentication-Results: arc.provider.example; arc=none\r\n" +
        "Authentication-Results: dmarc.provider.example; dmarc=pass header.from=sender.example\r\n" +
        "Authentication-Results: dkim-verifier.provider.example; dkim=pass header.d=sender.example\r\n" +
        "Authentication-Results: spf.provider.example; spf=pass smtp.mailfrom=sender.example\r\n",
    ).auth,
    "pass",
  );
});

test("parseSignals reports fail when any result in the run fails", () => {
  assert.equal(
    parseSignals(
      "Received: from mx.provider.example by store.provider.example\r\n" +
        "Authentication-Results: mx.provider.example; dmarc=pass\r\n" +
        "Authentication-Results: mx.provider.example; spf=pass; dmarc=fail\r\n",
    ).auth,
    "fail",
  );
});

test("parseSignals leaves absent and non-DMARC authentication results unknown", () => {
  for (const headers of [
    "",
    "Subject: synthetic message\r\n",
    "Authentication-Results: provider.example; spf=pass; dkim=pass\r\n",
    "Authentication-Results: provider.example; dmarc=none\r\n",
    "Authentication-Results: provider.example; dmarc=temperror\r\n",
  ]) {
    assert.deepEqual(parseSignals(headers), { auth: "unknown", bulk: false });
  }
});

test("parseSignals recognizes each bulk header trigger case-insensitively", () => {
  for (const headers of [
    "List-Unsubscribe: <https://example.com/unsubscribe>\r\n",
    "list-id: <news.example.com>\r\n",
    "Precedence: BULK\r\n",
    "precedence: list\r\n",
    "Precedence: junk\r\n",
    "List-Unsubscribe:\r\n",
    "Precedence:\r\n\tbulk\r\n",
  ]) {
    assert.deepEqual(parseSignals(headers), { auth: "unknown", bulk: true });
  }
  assert.equal(parseSignals("Precedence: normal\r\n").bulk, false);
  assert.equal(parseSignals("Precedence: bulkish\r\n").bulk, false);
});

test("isCalendarInvite finds nested calendar parts and ICS attachments", () => {
  assert.equal(
    isCalendarInvite(
      {
        type: "multipart/mixed",
        childNodes: [
          { type: "text/plain" },
          {
            type: "multipart/alternative",
            childNodes: [{ type: "TEXT/CALENDAR", disposition: "attachment" }],
          },
        ],
      },
      "Team meeting",
    ),
    true,
  );
  assert.equal(
    isCalendarInvite(
      {
        type: "multipart/mixed",
        childNodes: [{ type: "Application/ICS", disposition: "attachment" }],
      },
      null,
    ),
    true,
  );
  assert.equal(isCalendarInvite({ type: "text/calendar" }, null), true);
});

test("isCalendarInvite matches every trimmed subject prefix without regard to case", () => {
  for (const subject of [
    "Invitation: Team meeting",
    "UPDATED INVITATION: Team meeting",
    "Invitation Updated: Team meeting",
    "  nEw EvEnT: Team meeting  ",
    "Invitation:",
  ]) {
    assert.equal(isCalendarInvite(null, subject), true, subject);
    assert.equal(isCalendarInvite({ type: "text/plain" }, subject), true, subject);
  }
});

test("isCalendarInvite leaves absent data and ordinary registrations false", () => {
  for (const subject of [
    null,
    "",
    "Registration confirmed: Workshop",
    "Re: Invitation: Meeting",
    "Invitation without a colon",
    "New events: This week",
  ]) {
    assert.equal(isCalendarInvite(null, subject), false, subject ?? "null");
    assert.equal(
      isCalendarInvite(
        {
          type: "multipart/mixed",
          childNodes: [
            { type: "text/plain" },
            { type: "application/pdf", disposition: "attachment" },
          ],
        },
        subject,
      ),
      false,
      subject ?? "null",
    );
  }
});
