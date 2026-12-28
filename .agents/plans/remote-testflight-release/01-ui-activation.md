# Restore macOS control activation

In apps/apple/Tests/UI/CrewJourneys.swift add one private test helper taking XCUIElement. Compile click() on macOS and tap() on iOS. Route job selection, scope review and dismissal, editor focus, stop and confirmation, inbox and update selection through it. Use click() for the Mac consent checkbox. Preserve the existing iOS switch coordinate tap near the trailing edge.

Keep queries, scroll gestures, visibility and enablement checks, consent transition, text entry and relaunch, screenshots, timeouts and all six journeys intact. Do not change app controls or verifier signing. The regression signal is a real transition after activation, beginning with execution-state appearing after job selection. Run all three verifier destinations serially at one clean SHA. Each must run all journeys with zero skips or failures. Record package totals as well. A diagnostic rerun, screenshot or manually clicked control cannot qualify the release.

Keep separate evidence for each simulator invocation before running the next one because both use .proof/apple/ios. The historical candidate recorded in crew-yxbq reached 69 package tests and six journeys per destination. Use actual suite totals at the release SHA and investigate any missing journey.
