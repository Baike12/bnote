/**
 * The columns of a three-column layout, in **visual** order.
 *
 * The focused arrangement moves the panes between columns with CSS `order`
 * (see `focusedClass`), so their DOM order says nothing about where they are
 * on screen: a divider's neighbours have to be measured. Deriving them from
 * `mainColumn` again would be a second copy of the arrangement logic, and it
 * was already wrong once — the column on the right of the agent divider is
 * the notes column while the notes hold the middle, not the content column.
 *
 * Columns the shape does not mount (a parked layout renders only the content
 * column) are simply left out.
 */
export function columnsInOrder(host: HTMLElement): HTMLElement[] {
  const columns = Array.from(
    host.querySelectorAll<HTMLElement>(".study-left, .content-pane, .study-right"),
  );
  return columns.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
}
