import CoreFoundation
import Foundation

public enum CanonicalCommandJSON {
    private static let maximumBytes = 1024 * 1024
    private static let maximumDepth = 64
    private static let maximumInteger: Int64 = 9_007_199_254_740_991

    public static func encode<T: Encodable>(_ value: T) throws -> Data {
        do { return try normalize(JSONEncoder().encode(value)) }
        catch { throw CrewFailure.invalidInput }
    }

    public static func normalize(_ data: Data) throws -> Data {
        guard data.count <= maximumBytes else { throw CrewFailure.invalidInput }
        do {
            let parsed = try JSONSerialization.jsonObject(
                with: normalizeNumbers(data), options: [.fragmentsAllowed]
            )
            let value = try Value(parsed, depth: 0)
            var output: [UInt8] = []
            output.reserveCapacity(data.count)
            value.write(to: &output)
            guard output.count <= maximumBytes else { throw CrewFailure.invalidInput }
            return Data(output)
        } catch { throw CrewFailure.invalidInput }
    }

    private indirect enum Value {
        case null
        case bool(Bool)
        case integer(Int64)
        case string(String)
        case array([Value])
        case object([(String, Value)])

        init(_ input: Any, depth: Int) throws {
            guard depth <= maximumDepth else { throw CrewFailure.invalidInput }
            if input is NSNull { self = .null }
            else if let number = input as? NSNumber {
                if CFGetTypeID(number) == CFBooleanGetTypeID() { self = .bool(number.boolValue) }
                else {
                    let value = number.int64Value
                    guard value >= -maximumInteger, value <= maximumInteger,
                          number.doubleValue == Double(value) else { throw CrewFailure.invalidInput }
                    self = .integer(value)
                }
            } else if let string = input as? String { self = .string(string) }
            else if let array = input as? [Any] {
                self = .array(try array.map { try Value($0, depth: depth + 1) })
            } else if let object = input as? [String: Any] {
                guard object.keys.allSatisfy({ $0.utf8.allSatisfy { $0 < 128 } }) else {
                    throw CrewFailure.invalidInput
                }
                self = .object(try object.keys.sorted().map { key in
                    guard let item = object[key] else { throw CrewFailure.invalidInput }
                    return (key, try Value(item, depth: depth + 1))
                })
            } else { throw CrewFailure.invalidInput }
        }

        func write(to output: inout [UInt8]) {
            switch self {
            case .null: output.append(contentsOf: "null".utf8)
            case let .bool(value): output.append(contentsOf: (value ? "true" : "false").utf8)
            case let .integer(value): output.append(contentsOf: String(value).utf8)
            case let .string(value): CanonicalCommandJSON.quote(value, to: &output)
            case let .array(values):
                output.append(91)
                for (index, value) in values.enumerated() {
                    if index > 0 { output.append(44) }
                    value.write(to: &output)
                }
                output.append(93)
            case let .object(values):
                output.append(123)
                for (index, pair) in values.enumerated() {
                    if index > 0 { output.append(44) }
                    CanonicalCommandJSON.quote(pair.0, to: &output)
                    output.append(58)
                    pair.1.write(to: &output)
                }
                output.append(125)
            }
        }
    }

    private static func quote(_ string: String, to output: inout [UInt8]) {
        let hex = Array("0123456789abcdef".utf8)
        output.append(34)
        for byte in string.utf8 {
            switch byte {
            case 34: output.append(contentsOf: [92, 34])
            case 92: output.append(contentsOf: [92, 92])
            case 8: output.append(contentsOf: [92, 98])
            case 9: output.append(contentsOf: [92, 116])
            case 10: output.append(contentsOf: [92, 110])
            case 12: output.append(contentsOf: [92, 102])
            case 13: output.append(contentsOf: [92, 114])
            case 0...31: output.append(contentsOf: [92, 117, 48, 48, hex[Int(byte >> 4)], hex[Int(byte & 15)]])
            default: output.append(byte)
            }
        }
        output.append(34)
    }

    // Foundation can round a fractional literal near 2^53 to an integer. Validate
    // numeric lexemes before parsing; quoted bytes are left entirely untouched.
    private static func normalizeNumbers(_ data: Data) throws -> Data {
        let bytes = Array(data)
        var output: [UInt8] = []
        output.reserveCapacity(bytes.count)
        var index = 0
        var quoted = false
        while index < bytes.count {
            let byte = bytes[index]
            if quoted {
                output.append(byte)
                index += 1
                if byte == 92, index < bytes.count {
                    output.append(bytes[index])
                    index += 1
                } else if byte == 34 { quoted = false }
            } else if byte == 34 {
                quoted = true
                output.append(byte)
                index += 1
            } else if byte == 45 || (48...57).contains(byte) {
                let start = index
                repeat { index += 1 }
                while index < bytes.count && isNumberByte(bytes[index])
                output.append(contentsOf: try integerBytes(Array(bytes[start..<index])))
            } else {
                output.append(byte)
                index += 1
            }
        }
        return Data(output)
    }

    private static func isNumberByte(_ byte: UInt8) -> Bool {
        (48...57).contains(byte) || byte == 45 || byte == 43 || byte == 46 || byte == 69 || byte == 101
    }

    private static func integerBytes(_ token: [UInt8]) throws -> [UInt8] {
        var index = 0
        let negative = token.first == 45
        if negative { index += 1 }
        guard index < token.count else { throw CrewFailure.invalidInput }
        let start = index
        if token[index] == 48 { index += 1 }
        else {
            guard (49...57).contains(token[index]) else { throw CrewFailure.invalidInput }
            repeat { index += 1 } while index < token.count && (48...57).contains(token[index])
        }
        var digits = Array(token[start..<index])
        var fractionCount = 0
        if index < token.count, token[index] == 46 {
            index += 1
            let fractionStart = index
            while index < token.count && (48...57).contains(token[index]) { index += 1 }
            fractionCount = index - fractionStart
            guard fractionCount > 0 else { throw CrewFailure.invalidInput }
            digits.append(contentsOf: token[fractionStart..<index])
        }
        var exponent = 0
        if index < token.count, token[index] == 69 || token[index] == 101 {
            index += 1
            var exponentNegative = false
            if index < token.count, token[index] == 43 || token[index] == 45 {
                exponentNegative = token[index] == 45
                index += 1
            }
            let exponentStart = index
            while index < token.count && (48...57).contains(token[index]) {
                exponent = min(2 * maximumBytes, exponent * 10 + Int(token[index] - 48))
                index += 1
            }
            guard index > exponentStart else { throw CrewFailure.invalidInput }
            if exponentNegative { exponent = -exponent }
        }
        guard index == token.count else { throw CrewFailure.invalidInput }
        guard let significant = digits.firstIndex(where: { $0 != 48 }) else { return [48] }
        digits = Array(digits[significant...])
        let scale = exponent - fractionCount
        if scale < 0 {
            let removed = -scale
            guard removed < digits.count, digits.suffix(removed).allSatisfy({ $0 == 48 }) else {
                throw CrewFailure.invalidInput
            }
            digits.removeLast(removed)
        } else {
            guard digits.count + scale <= 16 else { throw CrewFailure.invalidInput }
            digits.append(contentsOf: repeatElement(UInt8(48), count: scale))
        }
        let limit = Array("9007199254740991".utf8)
        guard digits.count < limit.count || (digits.count == limit.count && !limit.lexicographicallyPrecedes(digits)) else {
            throw CrewFailure.invalidInput
        }
        return negative ? [45] + digits : digits
    }
}
