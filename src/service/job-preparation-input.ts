import { z } from "zod";
import { freezeSourceInput } from "./job-freeze-contract.ts";
import { publicationPreparationInput } from "./job-publication-preparation.ts";

export const jobPreparationInput = z.discriminatedUnion("kind",[
  freezeSourceInput.extend({kind:z.literal("freeze_candidate")}),publicationPreparationInput,
]);
