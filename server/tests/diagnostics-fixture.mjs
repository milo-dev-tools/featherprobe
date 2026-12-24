import {testManifest} from "./signed-plugin-fixture.mjs";
import draft from "../../plugins/load/next/plugin.draft.json" with {type:"json"};
import sample from "../../plugins/load/next/report.example.json" with {type:"json"};

export const manifest = await testManifest(draft);
export {sample};
