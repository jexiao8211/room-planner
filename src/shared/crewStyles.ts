// The styles a crew brief can name. A style is a guide for the whole crew, written in what the planner can show:
// wall and floor color, the colors and silhouettes of pieces, lamps and the color of their light, and the lighting
// mode. The lead takes the palette and the kinds of pieces from it, the designers the shapes, the stylist the rest.
import type { ColorSwatch } from "./types";

export interface CrewStyle {
  id: string;
  /** Shown on the chip. */
  label: string;
  /** One line for the form: what the room will feel like. */
  blurb: string;
  wallColor: string;
  floorColor: string;
  /** The palette the plan uses as it is: main furniture tone first, accents last. */
  palette: ColorSwatch[];
  /** How pieces are built: silhouettes, legs, heights, materials as colors. */
  shapes: string;
  /** The pieces and small things that make the style readable at a glance. */
  signature: string;
  /** Lighting mode, lamp kinds and the color of their light. */
  light: string;
  /** What would break the style. */
  avoid: string;
}

export const CREW_STYLES: CrewStyle[] = [
  {
    id: "japandi",
    label: "Japandi",
    blurb: "Low, pale and calm: light oak, linen, paper lanterns",
    wallColor: "#efe9dd",
    floorColor: "#c9ad86",
    palette: [
      { name: "Pale oak: all large furniture", hex: "#c8a878" },
      { name: "Undyed linen: bedding and upholstery", hex: "#e6dfd1" },
      { name: "Stone grey: ceramics and the rug", hex: "#a8a39a" },
      { name: "Soot black: thin frames and one lamp", hex: "#33312e" },
    ],
    shapes: "Everything low and horizontal: a platform bed barely off the floor, a bench instead of a chest, slim square legs, open slatted fronts. Flat planes, no curves except a round paper shade.",
    signature: "A round paper lantern pendant, a low bench, one branch in a tall ceramic vase, a flat woven rug, a single ink print hung low. Leave surfaces nearly empty.",
    light: "Evening. Paper lantern and one low table lamp, warm white #ffd8a8 at gentle intensity; blinds open.",
    avoid: "Tall bulky storage, shiny or saturated colors, more than one plant, clutter on surfaces.",
  },
  {
    id: "mid-century",
    label: "Mid-century",
    blurb: "Teak on tapered legs, mustard and teal, globe lamps",
    wallColor: "#f2ecdf",
    floorColor: "#9a6b43",
    palette: [
      { name: "Teak: all wooden furniture", hex: "#8a5a34" },
      { name: "Oatmeal tweed: upholstery", hex: "#d9cdb4" },
      { name: "Mustard: cushions and one chair", hex: "#d6a436" },
      { name: "Deep teal: the accent piece", hex: "#2f6f73" },
      { name: "Burnt orange: small things", hex: "#c8581a" },
    ],
    shapes: "Long low pieces lifted on thin tapered legs set in from the corners: a credenza instead of a cabinet, a sofa with a slim frame and loose cushions, a shell chair. Rounded rectangles, sliding fronts.",
    signature: "A low credenza, an arc or tripod floor lamp with a globe shade, a sunburst clock or abstract print, a geometric rug, a rubber plant in a pot on legs.",
    light: "Evening. Globe lamps in warm white #ffd8a8, one of them brighter over the seating.",
    avoid: "Chunky legless boxes, grey-on-grey, ornate detail.",
  },
  {
    id: "dark-academia",
    label: "Dark academia",
    blurb: "Deep green walls, walnut, brass lamps, books everywhere",
    wallColor: "#2f3b33",
    floorColor: "#4f3624",
    palette: [
      { name: "Dark walnut: desk, shelves and bed", hex: "#4a3122" },
      { name: "Oxblood leather: the reading chair", hex: "#6e2b2b" },
      { name: "Aged brass: lamps and frames", hex: "#b08d4a" },
      { name: "Parchment: bedding, paper, lampshades", hex: "#e8dcc2" },
      { name: "Bottle green: velvet and the banker's lamp", hex: "#1f4a3a" },
    ],
    shapes: "Heavy, upright and panelled: a pedestal desk with drawers down both sides, a tall bookcase with a cornice and rows of book spines in muted reds, greens and browns, a wingback chair with a high back, a bed with a tall headboard.",
    signature: "Stacks and rows of books on every surface, a green-shaded brass desk lamp, a globe, framed botanical or map prints hung close together, a dark patterned rug, a candlestick.",
    light: "Evening, blinds half closed in spirit: several small lamps in amber #ffb062 at low intensity, never one bright light.",
    avoid: "White furniture, bare surfaces, cool light, anything plastic or neon.",
  },
  {
    id: "cyberpunk",
    label: "Cyberpunk",
    blurb: "Near-black room lit by magenta and cyan neon",
    wallColor: "#14141c",
    floorColor: "#1b1b24",
    palette: [
      { name: "Graphite: all furniture bodies", hex: "#2a2c36" },
      { name: "Gunmetal: frames, legs and tech", hex: "#4a4e5c" },
      { name: "Neon magenta: light strips and one accent", hex: "#ff2fd0" },
      { name: "Neon cyan: light strips and screens", hex: "#22e6ff" },
      { name: "Ultraviolet: bedding or rug", hex: "#5b2bd6" },
    ],
    shapes: "Angular and low: a platform bed on a recessed plinth, a long desk on slab ends with two or three dark monitors, a racing-style chair, open metal shelving. Give pieces a thin bright edge strip (a part in a neon color) along one edge.",
    signature: "LED strips: long thin bars mounted on the walls near the ceiling and behind the desk and bed, each made a light source in magenta or cyan. A neon sign shape on the wall, a tower PC with a glowing panel, a dark rug with one neon line. No plants except one dark spiky one.",
    light: "Night, blinds closed. Every light is colored: magenta #ff2fd0 on one side of the room, cyan #22e6ff on the other, at high intensity; no warm white anywhere.",
    avoid: "Wood tones, beige, warm lamps, daylight.",
  },
  {
    id: "art-deco",
    label: "Art deco",
    blurb: "Navy and emerald velvet, gold lines, strict symmetry",
    wallColor: "#1f2a44",
    floorColor: "#2b2622",
    palette: [
      { name: "Black lacquer: cabinets and tables", hex: "#1c1a1a" },
      { name: "Emerald velvet: the main seat or headboard", hex: "#0f6b5c" },
      { name: "Gold: legs, edges, frames and lamps", hex: "#c9a24a" },
      { name: "Ivory: bedding, shades and marble tops", hex: "#efe6d2" },
      { name: "Blush: one small accent", hex: "#d8a59a" },
    ],
    shapes: "Symmetry first: pairs of everything either side of a center line. Curved, channel-tufted seats and headboards, stepped and fluted fronts, round or fan-shaped mirrors, slim gold legs and gold edge lines (thin parts in gold).",
    signature: "A fan or sunburst mirror, a pair of globe wall sconces, a bar cart or cocktail cabinet, a rug with a bold geometric border, a pair of matching table lamps.",
    light: "Evening. Paired lamps in warm white #ffd8a8; sconces a little dimmer than the table lamps.",
    avoid: "Asymmetry, rustic wood, casual clutter.",
  },
  {
    id: "retro-70s",
    label: "70s lounge",
    blurb: "Burnt orange, mustard and walnut, shag rug, globe lamps",
    wallColor: "#ead9b6",
    floorColor: "#6f4628",
    palette: [
      { name: "Walnut veneer: storage and tables", hex: "#6b4226" },
      { name: "Burnt orange: the main seat", hex: "#c8581a" },
      { name: "Mustard: cushions and one chair", hex: "#d9a21b" },
      { name: "Avocado: accents and a plant pot", hex: "#7c8a3a" },
      { name: "Cream: shag rug and lampshades", hex: "#efe2c4" },
    ],
    shapes: "Low, deep and rounded: a chunky modular sofa close to the floor, a round or kidney coffee table, a long low sideboard, mushroom and globe shapes. Thick rounded corners, no visible thin legs on seating.",
    signature: "A deep cream shag rug, an arc floor lamp with a globe, a mushroom table lamp, a record player on the sideboard, a wall of round and arched shapes in orange and brown, a hanging plant.",
    light: "Evening. Globe lamps in amber #ffb062, low and pooled; blinds half open.",
    avoid: "Grey, chrome-and-glass minimalism, cool light.",
  },
  {
    id: "coastal",
    label: "Mediterranean",
    blurb: "White plaster, terracotta floor, cobalt blue and olive",
    wallColor: "#f6f1e7",
    floorColor: "#c98f66",
    palette: [
      { name: "Whitewashed wood: large furniture", hex: "#e2d6c2" },
      { name: "Natural linen: bedding and upholstery", hex: "#eee6d6" },
      { name: "Cobalt blue: doors, cushions, ceramics", hex: "#2f5d8a" },
      { name: "Terracotta: pots and one textile", hex: "#c4633a" },
      { name: "Olive: plants and a throw", hex: "#77804a" },
    ],
    shapes: "Simple, sturdy and a little rustic: thick plank tops on square legs, a built-in looking low bench with cushions, arched shapes for mirrors and headboards, woven fronts.",
    signature: "An olive tree in a big terracotta pot, an arched mirror, striped blue-and-white cushions, a jute rug, blue ceramics on the table.",
    light: "Day, blinds open, sun in the room. Lamps off or barely on.",
    avoid: "Dark walls, heavy dark wood, more than two blues.",
  },
  {
    id: "jungle",
    label: "Urban jungle",
    blurb: "Rattan, terracotta and a room full of plants",
    wallColor: "#e9efe2",
    floorColor: "#b98f62",
    palette: [
      { name: "Rattan: seats, bed frame and shelves", hex: "#c79a5b" },
      { name: "Off-white cotton: bedding and upholstery", hex: "#f0eadb" },
      { name: "Leaf green: every plant, in two shades", hex: "#3f7d4b" },
      { name: "Terracotta: all the pots", hex: "#c0673f" },
      { name: "Deep forest: one wall-side accent", hex: "#234a35" },
    ],
    shapes: "Light, open and woven: rattan and bentwood frames you can see through, open plant shelving, round shapes, a hanging chair or pouf where a second armchair would go.",
    signature: "Plants at every height: a tall one in a corner, trailing ones on shelves and hung from the ceiling, small pots on every surface and the windowsill, all in terracotta. A jute rug, a botanical print.",
    light: "Day, blinds open. One warm lamp for the corner the sun misses.",
    avoid: "Bare corners, plastic-looking colors, heavy closed cabinets.",
  },
  {
    id: "pop",
    label: "Memphis pop",
    blurb: "White room, loud primaries, stripes and squiggles",
    wallColor: "#fbf7f1",
    floorColor: "#d9d2c6",
    palette: [
      { name: "Bright white: furniture bodies", hex: "#fafafa" },
      { name: "Hot pink: one big piece", hex: "#ff4f8b" },
      { name: "Sunshine yellow: a second big piece", hex: "#ffd23f" },
      { name: "Turquoise: legs, shelves and details", hex: "#19b5a5" },
      { name: "Cobalt: details and one lamp", hex: "#2b50d8" },
      { name: "Black: thin stripes and outlines", hex: "#1a1a1a" },
    ],
    shapes: "Toy-like geometry: every piece built from plain cylinders, spheres, cones and slabs, each part in a different palette color. Ball feet, a triangle or half-circle headboard, a shelf with slanted sides.",
    signature: "A rug in black-and-white stripes or a bold grid, a squiggle or zigzag wall shape, a lamp made of stacked spheres and cones, one piece that looks like sculpture.",
    light: "Day, blinds open, bright. Lamps neutral white #fff4e6.",
    avoid: "Wood tones, beige, matching sets, anything muted.",
  },
  {
    id: "industrial",
    label: "Industrial loft",
    blurb: "Concrete grey, black steel, cognac leather, bare bulbs",
    wallColor: "#8c8d8b",
    floorColor: "#4a4744",
    palette: [
      { name: "Black steel: frames, legs and shelving", hex: "#1e1e1e" },
      { name: "Reclaimed wood: tops and shelves", hex: "#7a5a3c" },
      { name: "Cognac leather: the main seat", hex: "#9a5b2e" },
      { name: "Raw canvas: bedding and rug", hex: "#cfc6b4" },
      { name: "Rust: one small accent", hex: "#a4472a" },
    ],
    shapes: "Frames you can see: thin black steel legs and uprights carrying thick wooden tops, open pipe shelving, a metal locker for storage, a bed on a low steel frame. Square and plain.",
    signature: "Bare-bulb pendants on long cords, a big factory clock or metal letter on the wall, a leather sofa or chair, a worn flat rug, a trolley on wheels.",
    light: "Evening. Bare bulbs in amber #ffb062, several of them, medium intensity.",
    avoid: "Pastels, ornament, plush matching sets.",
  },
];

export function crewStyle(id: string | undefined): CrewStyle | undefined {
  return id ? CREW_STYLES.find((s) => s.id === id) : undefined;
}
