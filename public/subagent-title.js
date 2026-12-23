// Keep the title button, including its rename handler and flex sizing, intact.
export function conversationTitle(button) {
  const hint = button.title;
  let sessionId, cursor, count, name, engine;
  function paint() {
    if (name === undefined) return;
    const active = Number.isSafeInteger(count) && count > 0;
    button.classList.toggle('running-subagents', active);
    button.textContent = active ? String(count) : name;
    if (active) {
      button.title = [name, engine, '正在运行 ' + count + ' 个子代理', hint].filter(Boolean).join(' · ');
      button.setAttribute('aria-label', button.title);
    } else {
      button.title = hint;
      button.removeAttribute('aria-label');
    }
  }
  return {
    render(id, title) {
      if (id !== sessionId) sessionId = count = undefined;
      name = title;
      paint();
    },
    reset() {
      sessionId = count = undefined;
      paint();
    },
    opened(frame) {
      sessionId = frame.sessionId;
      cursor = Number.isSafeInteger(frame.cursor) ? frame.cursor : 0;
      engine = frame.engine === 'codex' ? 'Codex' : frame.engine === 'pi' ? 'Pi' : '';
      count = frame.state?.runningSubagents;
    },
    update(frame) {
      if (!sessionId || frame.sessionId !== sessionId || !Number.isSafeInteger(frame.cursor) || frame.cursor <= cursor) return;
      cursor = frame.cursor;
      count = frame.event.count;
      paint();
    },
  };
}
