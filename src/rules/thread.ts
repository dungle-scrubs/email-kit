export interface Linked {
  readonly inReplyTo: readonly string[];
  readonly messageId: string | null;
  readonly references: readonly string[];
}

export interface Thread<TMessage> {
  readonly messages: readonly TMessage[];
  /** IDs of messages in this thread that were not among the ones given. */
  readonly missing: readonly string[];
}

function idsOf(message: Linked): readonly string[] {
  const linked = [...message.references, ...message.inReplyTo];
  return message.messageId === null ? linked : [message.messageId, ...linked];
}

/** Group messages that share any message ID, directly or through one another. */
export function groupThreads<TMessage extends Linked>(
  messages: readonly TMessage[],
): readonly Thread<TMessage>[] {
  let groups: { readonly ids: ReadonlySet<string>; readonly members: ReadonlySet<TMessage> }[] = [];
  for (const message of messages) {
    const ids = new Set(idsOf(message));
    const joined = groups.filter((group) => !group.ids.isDisjointFrom(ids));
    groups = groups.filter((group) => group.ids.isDisjointFrom(ids));
    groups.push({
      ids: new Set([...joined.flatMap((group) => [...group.ids]), ...ids]),
      members: new Set([...joined.flatMap((group) => [...group.members]), message]),
    });
  }
  return groups.map(({ ids, members }) => {
    const held = new Set([...members].map((message) => message.messageId));
    return {
      messages: messages.filter((message) => members.has(message)),
      missing: [...ids].filter((id) => !held.has(id)),
    };
  });
}
