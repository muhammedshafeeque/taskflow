/** react-markdown ships only as ES modules, which Jest does not load. Tests see the text as it was written. */
export default function Markdown({ children }: { children?: string | null }) {
  return <div>{children}</div>;
}
