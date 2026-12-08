import * as core from "@astraea/core";
import { createRequire } from "node:module";
console.log(Object.keys(core).length, typeof (core as any).fundingIndexDelta);
console.log(Object.keys((globalThis as any).process.moduleLoadList ?? {}).length);
