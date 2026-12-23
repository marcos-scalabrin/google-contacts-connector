/** A versão que está rodando. O package.json é o único lugar em que ela é escrita. */
import manifest from "../package.json" with { type: "json" };

export const { version: VERSION } = manifest;
