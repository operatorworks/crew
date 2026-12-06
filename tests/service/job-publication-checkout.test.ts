import test from "node:test";
import { checkoutScenarios, checkoutScenarioName, qualifyNativeCheckout } from "./job-publication-checkout-fixture.ts";

for(const scenario of checkoutScenarios)test(checkoutScenarioName(scenario),t=>qualifyNativeCheckout(t,scenario));
