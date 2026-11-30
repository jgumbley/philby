import AVFoundation
import Speech

final class Microphone: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "philby.microphone")
    let (inputs, continuation) = AsyncThrowingStream<AnalyzerInput, Error>.makeStream()
    private let format: AVAudioFormat
    private var errorObserver: NSObjectProtocol?

    static func authorize() async throws {
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw RecorderError("Allow microphone access in System Settings → Privacy & Security → Microphone, then reopen the transcription pane.")
        }
    }

    init(format: AVAudioFormat) throws {
        self.format = format
        super.init()
        guard let device = AVCaptureDevice.default(for: .audio) else { throw RecorderError("No default microphone.") }
        let input = try AVCaptureDeviceInput(device: device)
        let output = AVCaptureAudioDataOutput()
        guard session.canAddInput(input) else { throw RecorderError("Cannot add the microphone to the capture session.") }
        session.addInput(input)
        guard session.canAddOutput(output) else { throw RecorderError("Cannot attach the microphone audio output.") }
        session.addOutput(output)
        output.audioSettings = format.settings
        output.setSampleBufferDelegate(self, queue: queue)
        errorObserver = NotificationCenter.default.addObserver(forName: AVCaptureSession.runtimeErrorNotification,
                                                               object: session, queue: nil) { [continuation] note in
            continuation.finish(throwing: note.userInfo?[AVCaptureSessionErrorKey] as? Error ?? RecorderError("Microphone capture failed."))
        }
    }

    func start() throws {
        session.startRunning()
        guard session.isRunning else { throw RecorderError("Could not start the microphone.") }
    }

    func stop() {
        session.stopRunning()
        queue.sync { continuation.finish() }
    }

    deinit {
        if let errorObserver { NotificationCenter.default.removeObserver(errorObserver) }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let frames = sampleBuffer.numSamples
        guard frames > 0 else { return }
        guard let description = sampleBuffer.formatDescription else {
            continuation.finish(throwing: RecorderError("Missing microphone sample format."))
            return
        }
        let actual = AVAudioFormat(cmAudioFormatDescription: description)
        guard actual.commonFormat == format.commonFormat, actual.sampleRate == format.sampleRate,
              actual.channelCount == format.channelCount, actual.isInterleaved == format.isInterleaved || format.channelCount == 1,
              let capacity = AVAudioFrameCount(exactly: frames),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
            continuation.finish(throwing: RecorderError("The microphone returned an incompatible audio format."))
            return
        }
        buffer.frameLength = capacity
        do {
            try sampleBuffer.copyPCMData(fromRange: 0..<frames, into: buffer.mutableAudioBufferList)
            continuation.yield(AnalyzerInput(buffer: buffer))
        } catch {
            continuation.finish(throwing: error)
        }
    }
}
