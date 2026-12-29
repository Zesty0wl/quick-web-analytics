// Event properties: the details sent with an event, e.g. qwa("Signup", { props: { plan: "pro" } }).
//
// They're stored as the text of a flat JSON object of strings ({"plan":"pro"}) and "" when there are none. DuckDB-WASM
// for Workers ships without its JSON extension, so queries match that text with regular expressions. That's exact for
// this shape: a quote inside a key or value is always written \", so an unescaped quote after { or , starts a key.
// Values stay in their JSON-escaped form inside a query and are decoded on the way out.

/** The longest property name and value stored (longer ones are cut), so the longest name a query can ask for. */
export const MAX_PROP_LEN = 300;

/** A string as it's written inside JSON quotes: say "hi" → say \"hi\". */
export const encodeJsonText = (s: string) => JSON.stringify(s).slice(1, -1);

/** The reverse. Text that isn't valid (it was cut short, say) comes back as it is. */
export function decodeJsonText(s: string): string {
  if (!s.includes("\\")) return s;
  try {
    return JSON.parse(`"${s}"`) as string;
  } catch {
    return s;
  }
}
