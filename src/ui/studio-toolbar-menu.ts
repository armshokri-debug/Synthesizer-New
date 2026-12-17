const disclosureSelector = "details[data-st-toolbar-menu]";
const panelSelector = ".st-toolbar-menu-panel";

function placeToolbarMenu(details: HTMLDetailsElement): void {
  const panel = details.querySelector<HTMLElement>(panelSelector);
  const trigger = details.querySelector("summary");
  if (!panel || !trigger) return;

  if (typeof panel.showPopover === "function" && !panel.matches(":popover-open")) {
    panel.showPopover();
  }
  const viewport = window.visualViewport;
  const margin = 8;
  const left = (viewport?.offsetLeft ?? 0) + margin;
  const top = (viewport?.offsetTop ?? 0) + margin;
  const right = left + (viewport?.width ?? innerWidth) - margin * 2;
  const bottom = top + (viewport?.height ?? innerHeight) - margin * 2;
  const anchor = trigger.getBoundingClientRect();
  panel.style.maxWidth = Math.max(0, right - left) + "px";
  panel.style.maxHeight = Math.max(0, bottom - top) + "px";
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  panel.style.left = Math.max(left, Math.min(anchor.left, right - width)) + "px";
  const below = anchor.bottom + 6;
  const above = anchor.top - height - 6;
  panel.style.top = Math.max(top, Math.min(below + height <= bottom ? below : above, bottom - height)) + "px";
}

function closeToolbarMenu(details: HTMLDetailsElement): void {
  details.open = false;
  const panel = details.querySelector<HTMLElement>(panelSelector);
  if (panel && typeof panel.hidePopover === "function" && panel.matches(":popover-open")) panel.hidePopover();
}

export function captureStudioToolbarMenu(root: HTMLElement): string | undefined {
  return root.querySelector<HTMLDetailsElement>(disclosureSelector + "[open]")?.dataset.stToolbarMenu;
}

export function restoreStudioToolbarMenu(root: HTMLElement, key: string | undefined): void {
  if (!key) return;
  const menu = root.querySelector<HTMLDetailsElement>(`details[data-st-toolbar-menu="${CSS.escape(key)}"]`);
  if (!menu?.getClientRects().length) return;
  menu.open = true;
  placeToolbarMenu(menu);
}

export function bindStudioToolbarMenus(): void {
  const openedMenu = () => document.querySelector<HTMLDetailsElement>(disclosureSelector + "[open]");
  document.addEventListener("click", event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const trigger = target.closest(`${disclosureSelector} > summary`)?.closest<HTMLDetailsElement>(disclosureSelector);
    const open = openedMenu();
    if (trigger) {
      event.preventDefault();
      if (open) closeToolbarMenu(open);
      if (open !== trigger) {
        trigger.open = true;
        placeToolbarMenu(trigger);
      }
    } else if (open && !open.contains(target)) {
      closeToolbarMenu(open);
    }
  }, true);
  document.addEventListener("keydown", event => {
    const open = openedMenu();
    if (!open || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeToolbarMenu(open);
    open.querySelector("summary")?.focus();
  }, true);
  const reposition = () => {
    const open = openedMenu();
    if (open) placeToolbarMenu(open);
  };
  window.addEventListener("resize", reposition);
  window.visualViewport?.addEventListener("resize", reposition);
  window.visualViewport?.addEventListener("scroll", reposition);
}
