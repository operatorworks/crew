import { isUtf8 } from "node:buffer";
import { z } from "zod";

const marker="$crewCodingJSON";
const payload=z.strictObject({kind:z.enum(["string","literal"]),data:z.string().max(8*1024*1024)});
const tagged=(kind:z.infer<typeof payload>["kind"],value:unknown)=>({[marker]:{kind,data:Buffer.from(JSON.stringify(value)).toString("base64")}});

/** PostgreSQL jsonb cannot represent U+0000. Only SQL boundaries use this
 * lossless representation; hashes, Native messages and wire data stay original.
 * Literal objects using the reserved key are escaped before their children. */
export const codingJson={
  stringify(value:unknown):string {
    const result=JSON.stringify(value,(_key,entry:unknown)=>{
      if(typeof entry==="string" && entry.includes("\u0000"))return tagged("string",entry);
      if(entry && typeof entry==="object" && !Array.isArray(entry) && Object.hasOwn(entry,marker))return tagged("literal",entry);
      return entry;
    });
    if(result===undefined)throw new Error("Missing coding JSON value");
    return result;
  },
  read(value:unknown):unknown {
    return JSON.parse(JSON.stringify(value),(_key,entry:unknown)=>{
      if(!entry || typeof entry!=="object" || Array.isArray(entry) || !Object.hasOwn(entry,marker))return entry;
      const envelope=z.strictObject({[marker]:payload}).parse(entry)[marker];
      const bytes=Buffer.from(envelope.data,"base64");
      if(bytes.toString("base64")!==envelope.data || !isUtf8(bytes))throw new Error("Invalid stored coding JSON");
      const restored:unknown=JSON.parse(bytes.toString("utf8"));
      if(envelope.kind==="string" && typeof restored!=="string")throw new Error("Invalid stored coding string");
      if(envelope.kind==="literal" && (!restored || typeof restored!=="object" || Array.isArray(restored) || !Object.hasOwn(restored,marker)))throw new Error("Invalid stored coding literal");
      return restored;
    });
  },
};
