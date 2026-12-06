import Foundation
import Testing
@testable import CrewCore

@Test func recoveryFileTextWithNullCharactersIsVisibleAndLossless() throws {
    let original = "literal \\u0000, actual \u{0}, quote \"\n\t\r\u{1}e\u{301} 🪶"
    let displayed = JobPresentation.fileText(original)
    let label = "Text with control characters shown as escapes:\n"
    #expect(displayed.hasPrefix(label))
    #expect(!displayed.contains("\u{0}"))
    #expect(displayed.contains("literal \\\\u0000"))
    #expect(displayed.contains("actual \\u0000"))
    let decoded = try JSONDecoder().decode(String.self, from: Data(displayed.dropFirst(label.count).utf8))
    #expect(decoded.utf8.elementsEqual(original.utf8))
}

@Test func ordinaryRecoveryFileTextKeepsItsOriginalFormatting() {
    let original = "\\u0000 is literal text\n\tKeep e\u{301}, é and 🪶 exactly.\r\n"
    #expect(JobPresentation.fileText(original).utf8.elementsEqual(original.utf8))
}


@Test func publicationReviewExposesInvisibleControlsWithoutChangingTheirBytes() throws {
    let original = "Exact e\u{301} and é 🪶\u{1}\u{7f}\u{85}\u{202e}\u{2066}\r\n"
    let displayed = JobPresentation.fileText(original), label = "Text with control characters shown as escapes:\n"
    #expect(displayed.hasPrefix(label))
    for code in ["0001", "007f", "0085", "202e", "2066"] { #expect(displayed.contains("\\u" + code)) }
    let decoded = try JSONDecoder().decode(String.self, from: Data(displayed.dropFirst(label.count).utf8))
    #expect(decoded.utf8.elementsEqual(original.utf8))
}
