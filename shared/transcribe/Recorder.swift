import Darwin
import Foundation
import Speech

struct RecorderError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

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
        if final && !line.isEmpty { try file.write(contentsOf: Data((line + "\n").utf8)) }
        print("\r\u{1B}[2K" + line, terminator: final ? "\n" : "")
    }
}

@main @MainActor
final class Recorder {
    private var stopMicrophone: (() -> Void)?

    func stop() {
        guard let stopMicrophone else { exit(0) }
        stopMicrophone()
        self.stopMicrophone = {}
    }

    static func main() async {
        setbuf(stdout, nil)
        signal(SIGPIPE, SIG_IGN)
        let recorder = Recorder()
        let signals = [SIGHUP, SIGTERM, SIGINT].map { value in
            signal(value, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: value, queue: .main)
            source.setEventHandler { recorder.stop() }
            source.resume()
            return source
        }
        defer { for source in signals { source.cancel() } }
        DispatchQueue.global().async {
            _ = readLine()
            Task { @MainActor in recorder.stop() }
        }
        do { try await recorder.record() }
        catch {
            FileHandle.standardError.write(Data(("Transcription failed: " + error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }

    func record() async throws {
        guard SpeechTranscriber.isAvailable,
              let locale = await SpeechTranscriber.supportedLocale(equivalentTo: .current) else {
            throw RecorderError("On-device speech recognition is unavailable for the current language.")
        }
        try await Microphone.authorize()
        let module = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
        if let install = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
            print("Preparing the \(locale.identifier) speech model…")
            try await install.downloadAndInstall()
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else {
            throw RecorderError("No compatible speech input format.")
        }
        let analyzer = SpeechAnalyzer(modules: [module])
        try await analyzer.prepareToAnalyze(in: format)
        let microphone = try Microphone(format: format)
        let transcript = try Transcript()
        try microphone.start()
        stopMicrophone = { microphone.stop() }
        print("Recording → \(transcript.path)")
        let results = Task {
            do {
                for try await result in module.results {
                    try transcript.show(String(result.text.characters), final: result.isFinal)
                }
            } catch {
                stop()
                throw error
            }
        }
        do {
            let end = try await analyzer.analyzeSequence(microphone.inputs)
            if let end { try await analyzer.finalizeAndFinish(through: end) }
            else { await analyzer.cancelAndFinishNow() }
            try await results.value
            try transcript.file.close()
        } catch {
            stop()
            await analyzer.cancelAndFinishNow()
            throw error
        }
    }
}
