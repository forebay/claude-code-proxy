import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPOSITORY } from "./fixtures/home.js";

const SETTING_REFERENCE = "setting:";

/** The JSON text a C header's `#define <name>` spells as adjacent string literals. */
function definedText(header: string, name: string): string {
  const lines = header.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`#define ${name} `) || line.startsWith(`#define ${name}\t`));
  if (start < 0) throw new Error(`the header defines no ${name}`);
  const definition: string[] = [];
  for (let index = start; index < lines.length; index++) {
    definition.push(lines[index]!);
    if (!lines[index]!.trimEnd().endsWith("\\")) break;
  }
  const literals = definition.join("\n").match(/"(?:[^"\\]|\\.)*"/g) ?? [];
  return literals.map((literal) => literal.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
}

describe("the manifest", () => {
  it("declares the setting the front door's model map names with the one shape model_map.h holds", () => {
    const manifest = JSON.parse(readFileSync(join(REPOSITORY, "plugin.json"), "utf8"));
    const header = readFileSync(join(REPOSITORY, "siblings", "library", "include", "spisor", "model_map.h"), "utf8");
    const reference: string = manifest.frontDoor.modelMap;
    expect(reference.startsWith(SETTING_REFERENCE)).toBe(true);
    const declaration = manifest.settings[reference.slice(SETTING_REFERENCE.length)];
    expect(declaration?.type).toBe("structured");
    expect(declaration.shape).toEqual(JSON.parse(definedText(header, "SPISOR_MODEL_MAP_SHAPE")));
  });
});
