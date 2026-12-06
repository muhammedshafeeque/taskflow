/** The @mention popup for issue comments: filters the workspace users and draws a small keyboard-driven list. */

export type MentionUser = { _id: string; name: string; email: string };
type MentionProps = {
  items?: MentionUser[];
  command: (p: { id: string; label: string }) => void;
  clientRect?: (() => DOMRect | null) | null;
};

/** The suggestion options for Mention.configure, and setUsers to give it the latest users. */
export function createMentionSuggestion() {
  let users: MentionUser[] = [];
  const getUsers = () => users;
  const setUsers = (next: MentionUser[]) => {
    users = next;
  };
  const suggestion = {
    items: ({ query }: { query: string }) => {
      const users = getUsers() || [];
      if (users.length === 0) return [];
      const qRaw = (query || "").trim();
      const q = qRaw.replace(/^@/, "").toLowerCase().trim();
      const qTight = q.replace(/\s+/g, "");
      if (!q) return users;
      const filtered = users
        .filter((u) => {
          const name = (u.name || "").toLowerCase();
          const email = (u.email || "").toLowerCase();
          if (name.includes(q) || email.includes(q)) return true;
          const nameTight = name.replace(/\s+/g, "");
          const emailTight = email.replace(/\s+/g, "");
          return nameTight.includes(qTight) || emailTight.includes(qTight);
        })
        .slice(0, 50);
      return filtered.length ? filtered : users;
    },
    render: () => {
      let root: HTMLDivElement | null = null;
      let selectedIndex = 0;
      let items: MentionUser[] = [];
      let command: ((p: { id: string; label: string }) => void) | null = null;

      function mount() {
        if (root) return;
        root = document.createElement("div");
        root.style.position = "absolute";
        root.style.zIndex = "1000";
        document.body.appendChild(root);
      }

      function unmount() {
        if (root) root.remove();
        root = null;
      }

      function position(clientRect?: DOMRect | null) {
        if (!root || !clientRect) return;
        root.style.left = `${clientRect.left}px`;
        root.style.top = `${clientRect.bottom + 6}px`;
      }

      function renderList() {
        if (!root) return;
        root.innerHTML = "";
        const box = document.createElement("div");
        box.className =
          "w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] shadow-2xl overflow-hidden";
        const listEl = document.createElement("div");
        listEl.className = "max-h-60 overflow-auto p-1";

        if (items.length === 0) {
          const empty = document.createElement("div");
          empty.className = "px-3 py-2 text-xs text-[color:var(--text-muted)]";
          empty.textContent =
            (getUsers() || []).length === 0 ? "Loading users…" : "No matches";
          listEl.appendChild(empty);
        } else {
          items.forEach((u, i) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className =
              "w-full text-left px-3 py-2 rounded-lg transition flex flex-col gap-0.5 hover:bg-[color:var(--bg-surface)]";
            if (i === selectedIndex)
              btn.className += " bg-[color:var(--bg-surface)]";
            const name = document.createElement("div");
            name.className =
              "text-xs font-medium text-[color:var(--text-primary)] truncate";
            name.textContent = u.name;
            const email = document.createElement("div");
            email.className =
              "text-[11px] text-[color:var(--text-muted)] truncate";
            email.textContent = u.email;
            btn.append(name, email);
            btn.addEventListener("mousedown", (e) => e.preventDefault());
            btn.addEventListener("click", () =>
              command?.({ id: u._id, label: u.name }),
            );
            listEl.appendChild(btn);
          });
        }

        box.appendChild(listEl);
        root.appendChild(box);
      }

      return {
        onStart: (props: MentionProps) => {
          mount();
          items = props.items ?? [];
          selectedIndex = 0;
          command = props.command;
          renderList();
          position(props.clientRect?.());
        },
        onUpdate: (props: MentionProps) => {
          items = props.items ?? [];
          selectedIndex = 0;
          command = props.command;
          renderList();
          position(props.clientRect?.());
        },
        onKeyDown: (props: { event: KeyboardEvent }) => {
          if (props.event.key === "Escape") {
            unmount();
            return true;
          }
          if (props.event.key === "ArrowDown") {
            selectedIndex = Math.min(items.length - 1, selectedIndex + 1);
            renderList();
            return true;
          }
          if (props.event.key === "ArrowUp") {
            selectedIndex = Math.max(0, selectedIndex - 1);
            renderList();
            return true;
          }
          if (props.event.key === "Enter") {
            const item = items[selectedIndex];
            if (item) {
              command?.({ id: item._id, label: item.name });
              return true;
            }
          }
          return false;
        },
        onExit: () => {
          unmount();
        },
      };
    },
  };
  return { suggestion, setUsers };
}
