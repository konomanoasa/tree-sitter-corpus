import data from "./properties.json" with { type: "json" };
import { withoutCharacter } from "./ranges.js";

export const unicodeVersion = data.version;
export const inlineSpace = withoutCharacter(data.properties.White_Space, "\n");
export const extraSpace = withoutCharacter(inlineSpace, "\r");
