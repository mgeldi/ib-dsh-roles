/** Project DSH's attributed system updates onto the leading prompt that IB accepts. */
export function projectLeadingSystemPrompt(options) {
  const { messages } = options;
  const firstTurn = messages.findIndex(message => message.role !== 'system');
  if (firstTurn < 1 || !messages.some((message, index) => index > firstTurn && message.role === 'system')) {
    return options;
  }

  const sections = new Map();
  const history = [];
  let complete = false;
  for (const message of messages) {
    if (message.role !== 'system') {
      history.push(message);
      continue;
    }
    const { source } = message;
    // Leave opaque prompts for the Hermes transcript guard. Their earlier text cannot be
    // safely replaced by section name.
    if (source?.kind !== 'system-prompt' || !Array.isArray(source.sections)) return options;
    if (!source.reset && source.sections.length === 0) continue;
    if (source.reset) sections.clear();
    for (const section of source.sections) {
      if (section.state === 'retired') {
        sections.delete(section.name);
        continue;
      }
      const block = message.content[section.contentIndex];
      if (section.state !== 'active' || block?.type !== 'text') return options;
      sections.set(section.name, { name: section.name, order: section.order, block });
    }
    complete = source.complete === true;
  }

  // Match DSH's section order and omit replacement notices. The canonical text alone is
  // needed when the replaced instructions no longer appear in the model's prompt.
  const ordered = [...sections.values()].sort((a, b) =>
    a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const prompt = {
    ...messages[0],
    content: ordered.map(section => section.block),
    source: {
      kind: 'system-prompt',
      reset: true,
      ...(complete ? { complete: true } : {}),
      sections: ordered.map(({ name, order }, contentIndex) => ({ name, order, state: 'active', contentIndex })),
    },
  };
  return { ...options, messages: [prompt, ...history] };
}
