<script>
  // Minimal left panel for a future backend map source whose kind has no
  // dedicated frontend view yet (the land base is still shown on the map).
  let { title = 'Map source', message = '', width = 360, oncollapse } = $props()
</script>

<aside class="panel" style="width:{width}px">
  <header class="lhead">
    <div class="lhead-title">
      <span class="lmark" aria-hidden="true"></span>
      <span class="micro">{title}</span>
    </div>
    <button
      class="sq-btn"
      type="button"
      onclick={oncollapse}
      aria-label="Collapse panel"
      title="Collapse panel"
    >
      ×
    </button>
  </header>
  <div class="pbody">
    <div class="placeholder" role="status">
      <div class="micro">{title}</div>
      <p>{message}</p>
    </div>
  </div>
</aside>

<style>
  .panel {
    height: 100vh;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--panel);
    border-right: 1px solid var(--line);
    overflow: hidden;
  }

  .lhead {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.55rem 1rem 0.5rem;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
  }

  .lhead-title {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
  }

  .lhead-title .micro {
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .lmark {
    width: 0.5rem;
    height: 0.5rem;
    flex: none;
    display: inline-block;
    background: var(--dim);
  }

  .pbody {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 0.9rem 1rem 1.2rem;
  }

  .placeholder {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    font-size: 0.7rem;
    line-height: 1.55;
    letter-spacing: 0.04em;
    color: var(--dim);
  }

  .placeholder p {
    margin: 0;
    overflow-wrap: anywhere;
  }
</style>
