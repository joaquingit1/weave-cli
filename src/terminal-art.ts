// Original angular W, drawn with connected terminal strokes at three sizes.
const outlines = [
  [
    "╭───────╮           ╭───────╮           ╭────────╮",
    "╰╮      ╰╮         ╭╯       ╰╮         ╭╯       ╭╯",
    " │       │        ╭╯         ╰╮        │        │",
    " ╰╮      ╰╮       │           │       ╭╯       ╭╯",
    "  │       ╰╮     ╭╯           ╰╮     ╭╯       ╭╯",
    "  ╰╮       │    ╭╯             ╰╮    │        │",
    "   │       ╰╮  ╭╯               ╰╮  ╭╯       ╭╯",
    "   ╰╮       ╰╮ │        ╭╮       │ ╭╯       ╭╯",
    "    ╰╮       │╭╯       ╭╯╰╮      ╰╮│        │",
    "     │       ╰╯       ╭╯  ╰╮      ╰╯       ╭╯",
    "     ╰╮              ╭╯    ╰╮              │",
    "      │             ╭╯      │             ╭╯",
    "      ╰╮           ╭╯       ╰╮           ╭╯",
    "       │          ╭╯         ╰╮          │",
    "       ╰╮        ╭╯           ╰╮        ╭╯",
    "        ╰────────╯             ╰────────╯",
  ],
  [
    "╭─────╮        ╭─────╮       ╭──────╮",
    "╰╮    ╰╮      ╭╯     ╰╮     ╭╯     ╭╯",
    " │     ╰╮    ╭╯       ╰╮    │      │",
    " ╰╮     │    │         │   ╭╯     ╭╯",
    "  │     ╰╮  ╭╯         ╰╮ ╭╯     ╭╯",
    "  ╰╮     ╰╮╭╯    ╭╮     ╰╮│     ╭╯",
    "   ╰╮     ╰╯    ╭╯╰╮     ╰╯     │",
    "    │          ╭╯  ╰╮          ╭╯",
    "    ╰╮         │    │         ╭╯",
    "     │        ╭╯    ╰╮        │",
    "     ╰╮      ╭╯      ╰╮      ╭╯",
    "      ╰──────╯        ╰──────╯",
  ],
  [
    "╭───╮     ╭───╮     ╭────╮",
    "╰╮  ╰╮   ╭╯   ╰╮   ╭╯   ╭╯",
    " │   │  ╭╯     ╰╮  │    │",
    " ╰╮  ╰╮╭╯       ╰╮╭╯   ╭╯",
    "  │   ╰╯    ╭╮   ╰╯   ╭╯",
    "  ╰╮       ╭╯╰╮      ╭╯",
    "   │      ╭╯  │      │",
    "   ╰╮    ╭╯   ╰╮    ╭╯",
    "    ╰────╯     ╰────╯",
  ],
];

export function weaveArtwork(width: number, rows: number, ascii: boolean): string {
  const outline = outlines.find((art) => rows >= art.length && art.every((line) => line.length <= width));
  const art = outline?.join("\n") ?? "";
  if (!ascii) return art;
  return art.replaceAll("─", "-").replaceAll("│", "|").replace(/[╭╮╰╯]/g, "+");
}
