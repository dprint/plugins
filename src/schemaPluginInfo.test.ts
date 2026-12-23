import { expect, it } from "vitest";
import { readSchemaPluginInfo } from "./schemaPluginInfo.js";

it("should read the plugin info of a schema", () => {
  const info = {
    displayName: "typescript",
    description: "TypeScript code formatter.",
    keywords: ["typescript"],
    configKey: "typescript",
    fileExtensions: ["ts"],
    fileNames: [],
    configExcludes: ["**/node_modules"],
    defaultConfig: { associations: ["**/*.mts"] },
    configItems: [{ match: { fileExtensions: ["sh"] }, config: { commands: [{ command: "shfmt", exts: ["sh"] }] } }],
  };
  expect(readSchemaPluginInfo({ "x-plugin": info, properties: {} })).toEqual(info);
});

it("should leave out what isn't plugin info", () => {
  expect(readSchemaPluginInfo({ properties: {} })).toEqual(undefined);
  expect(readSchemaPluginInfo({ "x-plugin": ["a"] })).toEqual(undefined);
  expect(readSchemaPluginInfo(null)).toEqual(undefined);
  expect(readSchemaPluginInfo("text")).toEqual(undefined);
  expect(
    readSchemaPluginInfo({
      "x-plugin": {
        description: 1,
        keywords: ["a", 2],
        configKey: "a",
        fileExtensions: "ts",
        unknown: "a",
        defaultConfig: ["a"],
        configItems: [{ match: { fileExtensions: "sh" }, config: {} }],
      },
    }),
  ).toEqual({ configKey: "a" });
  // not from the prototype
  expect(readSchemaPluginInfo(JSON.parse(`{ "x-plugin": { "constructor": "a" } }`))).toEqual({});
});

it("should strip the dprint-plugin- prefix from displayName", () => {
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "dprint-plugin-blood" } }))
    .toEqual({ displayName: "blood" });
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "jakebailey/dprint-plugin-gofumpt" } }))
    .toEqual({ displayName: "jakebailey/gofumpt" });
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "g-plane/malva" } }))
    .toEqual({ displayName: "g-plane/malva" });
  // empty or prefix-only values are omitted
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "" } })).toEqual({});
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "dprint-plugin-" } })).toEqual({});
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "org/dprint-plugin-" } })).toEqual({});
});
