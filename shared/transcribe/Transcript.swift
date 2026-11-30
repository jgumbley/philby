import Darwin
import Foundation

struct Transcript {
    let file: FileHandle
    let path: String

    init() throws {
        let directory = "transcripts"
        guard mkdir(directory, 0o700) == 0 || errno == EEXIST else { throw POSIXError(.init(rawValue: errno)!) }
        let parent = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard parent >= 0 else { throw POSIXError(.init(rawValue: errno)!) }
        defer { Darwin.close(parent) }
        let stamp = Date.ISO8601FormatStyle().format(.now).replacingOccurrences(of: ":", with: "")
        let name = "\(stamp)-\(UUID().uuidString.prefix(8)).txt"
        let fd = openat(parent, name, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw POSIXError(.init(rawValue: errno)!) }
        file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        path = directory + "/" + name
    }

    func show(_ text: String, final: Bool) throws {
        let line = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let clear = "\r\u{1B}[2K"
        if final {
            if !line.isEmpty { try file.write(contentsOf: Data((line + "\n").utf8)) }
            print(clear + line)
            return
        }
        var size = winsize()
        guard ioctl(STDOUT_FILENO, TIOCGWINSZ, &size) == 0 else { return }
        let preview = Self.preview(line, columns: Int(size.ws_col))
        print(clear + "\u{1B}[?7l" + preview + "\r\u{1B}[?7h", terminator: "")
    }

    static func preview(_ text: String, columns: Int) -> String {
        let line = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        var start = line.endIndex
        var remaining = max(0, columns - 1)
        while start > line.startIndex {
            let previous = line.index(before: start)
            let character = line[previous]
            let width = character.unicodeScalars.reduce(0) { total, scalar in
                let cells = wcwidth(wchar_t(scalar.value))
                return total + (cells < 0 ? 2 : Int(cells))
            }
            guard width <= remaining else { break }
            remaining -= width
            start = previous
        }
        let suffix = line[start...]
        if start > line.startIndex, line[line.index(before: start)] != " ",
           let space = suffix.firstIndex(of: " ") {
            return String(line[line.index(after: space)...])
        }
        return String(suffix)
    }
}
