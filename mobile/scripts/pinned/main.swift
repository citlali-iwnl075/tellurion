// Opens one pinned HTTPS connection the way TellurionPhone.swift does. Prints OK, or the system's error code.
import CryptoKit
import Foundation

final class Pinned: NSObject, URLSessionDataDelegate {
    let pin: String
    init(pin: String) { self.pin = pin }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let trust = challenge.protectionSpace.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              SHA256.hash(data: SecCertificateCopyData(leaf) as Data).map({ String(format: "%02x", $0) }).joined().hasPrefix(pin)
        else { completionHandler(.cancelAuthenticationChallenge, nil); return }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if error == nil, (task.response as? HTTPURLResponse)?.statusCode == 200 { print("OK"); exit(0) }
        print("FAILED \((error as NSError?)?.code ?? 0)")
        exit(1)
    }
}

let config = URLSessionConfiguration.ephemeral
config.timeoutIntervalForResource = 10
URLSession(configuration: config, delegate: Pinned(pin: CommandLine.arguments[2]), delegateQueue: nil)
    .dataTask(with: URL(string: CommandLine.arguments[1])!).resume()
RunLoop.main.run()
