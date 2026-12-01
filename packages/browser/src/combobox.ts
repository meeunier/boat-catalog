// A search field with its results listed in place below it, following the WAI-ARIA combobox
// pattern with list autocomplete. The list stays in the page flow instead of a popup, so it can
// fill and scroll inside a fixed space without moving the rest of the form while people type.

export interface InlineComboboxOptions<T> {
  input: HTMLInputElement;
  /** An element with `role="listbox"` and an `id`. It is hidden while there are no results. */
  list: HTMLElement;
  find: (query: string) => Promise<readonly T[] | undefined> | readonly T[] | undefined;
  /** The text placed in the field when a result is chosen. */
  label: (item: T) => string;
  /** The content of one result row. */
  render: (item: T) => Node[];
  onSelect: (item: T) => void;
  /** Runs when the text changes, before the new search. */
  onEdit?: (query: string) => void;
  onResults?: (items: readonly T[], query: string) => void;
  onError?: (error: unknown) => void;
}

export interface InlineCombobox {
  /** Search for `query` and list the results. */
  search(query: string): void;
  /** Clear the results and ignore searches still running. */
  clear(): void;
}

/**
 * Connect a text field to an in-place result list. Arrow keys move through results, Enter
 * chooses one, Escape clears the list first and then reaches the surrounding page, and a click
 * or tap chooses a result.
 */
export function createInlineCombobox<T>(options: InlineComboboxOptions<T>): InlineCombobox {
  const { input, list } = options;
  let items: readonly T[] = [];
  let active = -1;
  let request = 0;

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');

  function setActive(index: number) {
    list.children[active]?.setAttribute('aria-selected', 'false');
    active = index;
    const option = list.children[index];
    if (!option) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function show(next: readonly T[]) {
    items = next;
    active = -1;
    input.removeAttribute('aria-activedescendant');
    list.replaceChildren(...next.map((item, index) => {
      const option = document.createElement('li');
      option.id = `${list.id}-${index}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      option.append(...options.render(item));
      return option;
    }));
    list.scrollTop = 0;
    list.hidden = next.length === 0;
    input.setAttribute('aria-expanded', String(next.length > 0));
  }

  function choose(index: number) {
    if (index < 0 || index >= items.length) return;
    const item = items[index] as T;
    input.value = options.label(item);
    show([]);
    options.onSelect(item);
  }

  async function search(query: string) {
    const current = ++request;
    try {
      const found = (await options.find(query)) ?? [];
      if (current !== request) return;
      show(found);
      options.onResults?.(found, query);
    } catch (error) {
      if (current !== request) return;
      show([]);
      options.onError?.(error);
    }
  }

  input.addEventListener('input', () => {
    options.onEdit?.(input.value);
    void search(input.value);
  });

  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    const count = items.length;
    if (event.key === 'ArrowDown' && count) {
      event.preventDefault();
      setActive((active + 1) % count);
    } else if (event.key === 'ArrowUp' && count) {
      event.preventDefault();
      setActive(active <= 0 ? count - 1 : active - 1);
    } else if (event.key === 'Enter' && active >= 0) {
      event.preventDefault();
      choose(active);
    } else if (event.key === 'Escape' && count) {
      event.preventDefault();
      show([]);
    }
  });

  list.addEventListener('click', (event) => {
    const option = (event.target as Element | null)?.closest('[role="option"]');
    if (option) choose(Array.prototype.indexOf.call(list.children, option));
  });

  return {
    search: (query) => void search(query),
    clear() {
      request++;
      show([]);
    },
  };
}
