import Foundation
import Security
import CryptoKit
import WebKit

final class PhoneViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(TellurionPhone())
    }
}

private func hex<D: Sequence>(_ bytes: D) -> String where D.Element == UInt8 {
    bytes.map { String(format: "%02x", $0) }.joined()
}

private enum PhoneFailure: Error {
    case invalid
    case keychain(OSStatus)
    // A short reason the page may show. It never carries addresses, keys or message text.
    static func reason(_ error: Error) -> String {
        if case PhoneFailure.keychain(let status) = error { return "KEY\(status)" }
        return "APP"
    }
}

private final class PhoneRequest: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let pin: String
    let address: String
    let call: CAPPluginCall
    private var data = Data()
    private var verified = false
    private var refused = false
    let limit: Int

    init(pin: String, address: String, call: CAPPluginCall, file: Bool) {
        self.limit = file ? 6 * 1024 * 1024 : 524288
        self.pin = pin
        self.address = address
        self.call = call
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == address, space.port == 43821,
              let trust = space.serverTrust, let leaf = SecTrustGetCertificateAtIndex(trust, 0),
              hex(SHA256.hash(data: SecCertificateCopyData(leaf) as Data)).hasPrefix(pin)
        else { refused = true; completionHandler(.cancelAuthenticationChallenge, nil); return }
        verified = true
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive bytes: Data) {
        guard data.count + bytes.count <= limit else { dataTask.cancel(); return }
        data.append(bytes)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { session.finishTasksAndInvalidate() }
        let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        guard error == nil, verified, status == 200, let text = String(data: data, encoding: .utf8)
        else {
            call.reject("OFFLINE", refused ? "PIN" : error.map { "NET\(($0 as NSError).code)" } ?? "HTTP\(status)")
            return
        }
        call.resolve(["body": text])
    }
}

// S413: streams one API answer to the page. Redirects are refused so the key stays with its address.
private final class ApiRequest: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let chunk: (Data) -> Void
    private let done: (Int?) -> Void
    private var total = 0

    init(chunk: @escaping (Data) -> Void, done: @escaping (Int?) -> Void) {
        self.chunk = chunk
        self.done = done
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive bytes: Data) {
        guard (dataTask.response as? HTTPURLResponse)?.statusCode == 200 else { return }
        total += bytes.count
        guard total <= 4 * 1024 * 1024 else { dataTask.cancel(); return }
        chunk(bytes)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { session.finishTasksAndInvalidate() }
        done(error == nil ? (task.response as? HTTPURLResponse)?.statusCode : nil)
    }
}

@objc(TellurionPhone)
public final class TellurionPhone: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    public let identifier = "TellurionPhone"
    public let jsName = "TellurionPhone"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "haptic", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "key", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sign", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "savePart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exchange", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "apiKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "apiStop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "apiRequest", returnType: CAPPluginReturnPromise)
    ]

    @objc func haptic(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            defer { call.resolve() }
            guard let page = self.webView?.url, page.scheme == "capacitor", page.host == "localhost",
                  page.port == nil, self.webView?.window?.isKeyWindow == true else { return }
            let style: UIImpactFeedbackGenerator.FeedbackStyle
            switch call.getString("style") {
            case "light": style = .light
            case "medium": style = .medium
            case "snap": style = .rigid
            default: return
            }
            UIImpactFeedbackGenerator(style: style).impactOccurred()
        }
    }

    private func withPage(_ call: CAPPluginCall, _ work: @escaping () throws -> Void) {
        DispatchQueue.main.async {
            guard let page = self.webView?.url, page.scheme == "capacitor", page.host == "localhost", page.port == nil
            else { call.reject("FORBIDDEN"); return }
            do { try work() } catch { call.reject("OFFLINE", PhoneFailure.reason(error)) }
        }
    }

    private func signingKey(create: Bool) throws -> P256.Signing.PrivateKey {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "app.tellurion.mobile",
            kSecAttrAccount as String: "phone.v1"
        ]
        var read = query
        read[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &value)
        if status == errSecSuccess, let bytes = value as? Data {
            return try P256.Signing.PrivateKey(rawRepresentation: bytes)
        }
        guard create && status == errSecItemNotFound else { throw PhoneFailure.keychain(status) }
        let key = P256.Signing.PrivateKey()
        var item = query
        item[kSecValueData as String] = key.rawRepresentation
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let added = SecItemAdd(item as CFDictionary, nil)
        guard added == errSecSuccess else { throw PhoneFailure.keychain(added) }
        return key
    }

    @objc func key(_ call: CAPPluginCall) {
        withPage(call) {
            let raw = try self.signingKey(create: true).publicKey.x963Representation
            call.resolve(["platform": UIDevice.current.userInterfaceIdiom == .pad ? "ipados" : "ios",
                          "publicKey": hex(raw), "fingerprint": hex(SHA256.hash(data: raw))])
        }
    }

    @objc func sign(_ call: CAPPluginCall) {
        withPage(call) {
            guard let message = call.getString("message"), message.utf8.count <= 512,
                  message.hasPrefix("Tellurion/pair/v1\n") || message.hasPrefix("Tellurion/prove/v1\n")
                    || message.range(of: #"^Tellurion/phone-write/v1\n[0-9a-f]{64}\n[0-9]{13}\n[0-9a-f]{64}$"#, options: .regularExpression) != nil
            else { throw PhoneFailure.invalid }
            let sig = try self.signingKey(create: false).signature(for: Data(message.utf8))
            call.resolve(["signature": hex(sig.rawRepresentation)])
        }
    }

    // Keep a temporary protected source for the OS picker. This plugin never
    // accepts a destination path or opens a returned document.
    private var exportCall: CAPPluginCall?
    private var exportDirectory: URL?
    private weak var exportPicker: UIDocumentPickerViewController?

    private struct PartialFile {
        let ref: String
        let name: String
        let sha: String
        let total: Int
        let dir: URL
        let url: URL
        var received = 0
        var digest = SHA256()
    }
    private var partial: PartialFile?
    private var expiry: DispatchWorkItem?
    private var exportBytes: Int?

    private func dropPartial() {
        expiry?.cancel()
        expiry = nil
        if let dir = partial?.dir { try? FileManager.default.removeItem(at: dir) }
        partial = nil
    }

    @objc func savePart(_ call: CAPPluginCall) {
        withPage(call) {
            guard self.exportCall == nil,
                  let name = call.getString("name"), name.utf8.count <= 240, name.utf16.count <= 160,
                  name == name.trimmingCharacters(in: .whitespacesAndNewlines),
                  !name.hasPrefix("."), !name.hasPrefix("~"),
                  name.range(of: #"(?i)\A[^/\\:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+\.(txt|md|csv|json|pdf|png|jpg|jpeg|gif|webp|docx|xlsx|pptx|mp4|mov|m4v|webm)\z"#, options:.regularExpression) != nil,
                  let ref=call.getString("ref"), ref.range(of:#"\A[0-9a-f]{32}\z"#,options:.regularExpression) != nil,
                  let hash=call.getString("sha256"), hash.range(of:#"\A[0-9a-f]{64}\z"#,options:.regularExpression) != nil,
                  let total=call.getInt("bytes"), total>0, total<=200 * 1024 * 1024,
                  let offset=call.getInt("offset"), offset>=0, offset<total, offset%384000==0,
                  let encoded=call.getString("content"), encoded.utf8.count<=512000,
                  let bytes=Data(base64Encoded:encoded), bytes.count==min(384000,total-offset)
            else { throw PhoneFailure.invalid }
            do {
                if offset == 0 {
                    self.dropPartial()
                    let dir=FileManager.default.temporaryDirectory.appendingPathComponent("tellurion-export-"+UUID().uuidString,isDirectory:true)
                    try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:false)
                    let url=dir.appendingPathComponent(name)
                    self.partial=PartialFile(ref:ref,name:name,sha:hash,total:total,dir:dir,url:url)
                    try Data().write(to:url,options:[.completeFileProtection,.withoutOverwriting])
                }
                guard var part=self.partial, part.ref==ref, part.sha==hash, part.name==name,
                      part.total==total, part.received==offset else { throw PhoneFailure.invalid }
                let file=try FileHandle(forWritingTo:part.url)
                do {
                    defer { try? file.close() }
                    guard try file.seekToEnd() == UInt64(offset) else { throw PhoneFailure.invalid }
                    try file.write(contentsOf:bytes)
                }
                part.digest.update(data:bytes)
                part.received+=bytes.count
                self.expiry?.cancel()
                if part.received < total {
                    self.partial=part
                    let folder=part.dir
                    let work=DispatchWorkItem { [weak self] in
                        if self?.partial?.dir==folder { self?.dropPartial() }
                    }
                    self.expiry=work
                    DispatchQueue.main.asyncAfter(deadline:.now()+1200,execute:work)
                    call.resolve(["received":part.received])
                    return
                }
                guard hex(part.digest.finalize())==hash, let host=self.bridge?.viewController,
                      host.view.window != nil, host.presentedViewController == nil else { throw PhoneFailure.invalid }
                self.partial=nil
                let picker=UIDocumentPickerViewController(forExporting:[part.url], asCopy:true)
                picker.delegate=self
                self.exportCall=call
                self.exportDirectory=part.dir
                self.exportBytes=part.total
                self.exportPicker=picker
                host.present(picker,animated:true)
            } catch {
                self.dropPartial()
                throw error
            }
        }
    }

    private func finishExport(_ saved: Bool) {
        let pending = exportCall
        exportCall = nil
        exportPicker = nil
        if let folder = exportDirectory { try? FileManager.default.removeItem(at: folder) }
        exportDirectory = nil
        if let size = exportBytes {
            exportBytes = nil
            pending?.resolve(["received":size, "saved":saved])
        } else {
            pending?.resolve(["saved":saved])
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === exportPicker { finishExport(false) }
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if controller === exportPicker { finishExport(!urls.isEmpty) }
    }

    @objc func saveFile(_ call: CAPPluginCall) {
        withPage(call) {
            guard self.exportCall == nil, let host = self.bridge?.viewController,
                  host.view.window != nil, host.presentedViewController == nil,
                  let name = call.getString("name"), name.utf8.count <= 240, name.utf16.count <= 160,
                  name == name.trimmingCharacters(in: .whitespacesAndNewlines),
                  !name.hasPrefix("."), !name.hasPrefix("~"),
                  name.range(of: #"(?i)\A[^/\\:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+\.(txt|md|csv|json|pdf|png|jpg|jpeg|gif|webp|docx|xlsx|pptx|mp4|mov|m4v|webm)\z"#, options: .regularExpression) != nil,
                  let encoded = call.getString("content"), encoded.utf8.count <= 5_592_408,
                  let bytes = Data(base64Encoded: encoded), bytes.count <= 4 * 1024 * 1024
            else { throw PhoneFailure.invalid }
            let manager = FileManager.default
            let dir = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try manager.createDirectory(at: dir, withIntermediateDirectories: false)
            let url = dir.appendingPathComponent(name)
            do { try bytes.write(to: url, options: [.completeFileProtection, .withoutOverwriting]) }
            catch { try? manager.removeItem(at: dir); throw error }
            let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
            picker.delegate = self
            self.exportCall = call
            self.exportDirectory = dir
            self.exportPicker = picker
            host.present(picker, animated: true)
        }
    }

    @objc func exchange(_ call: CAPPluginCall) {
        withPage(call) {
            guard let ip = call.getString("address"), ip != "100.100.100.100",
                  let pin = call.getString("pin"), pin.utf8.count == 32, pin.allSatisfy({ "0123456789abcdef".contains($0) }),
                  let body = call.getString("body"), body.utf8.count <= 524288
            else { throw PhoneFailure.invalid }
            let octets = ip.components(separatedBy: ".").compactMap { UInt8($0) }
            guard octets.count == 4, octets.map({ String($0) }).joined(separator: ".") == ip,
                  octets[0] == 100, (64...127).contains(octets[1]),
                  let url = URL(string: "https://\(ip):43821/phone/v1")
            else { throw PhoneFailure.invalid }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.httpBody = Data(body.utf8)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("close", forHTTPHeaderField: "Connection")
            let config = URLSessionConfiguration.ephemeral
            config.httpCookieStorage = nil
            config.urlCredentialStorage = nil
            config.urlCache = nil
            config.timeoutIntervalForResource = 16
            let input = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any]
            let op = input?["op"] as? String
            guard body.utf8.count <= 4096 || op == "part" else { throw PhoneFailure.invalid }
            let file = op == "file"
            let delegate = PhoneRequest(pin: pin, address: ip, call: call, file: file)
            URLSession(configuration: config, delegate: delegate, delegateQueue: nil).dataTask(with: req).resume()
        }
    }

    // S413: the key lives in the Keychain, belongs to one address and is never handed back to the page.
    private var apiTasks: [String: URLSessionTask] = [:]

    private func apiBase(_ call: CAPPluginCall) throws -> String {
        guard let base = call.getString("baseUrl"), base.utf8.count <= 2048, !base.hasSuffix("/"),
              base.range(of: #"\Ahttps://[A-Za-z0-9.\-\[\]:]+(/[A-Za-z0-9._~\-/]*)?\z"#, options: .regularExpression) != nil,
              let url = URLComponents(string: base), url.host?.isEmpty == false, url.user == nil
        else { throw PhoneFailure.invalid }
        return base
    }

    private func apiItem(_ base: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "app.tellurion.mobile.api",
         kSecAttrAccount as String: base]
    }

    private func apiKeyFor(_ base: String) -> String? {
        var read = apiItem(base)
        read[kSecReturnData as String] = true
        var value: CFTypeRef?
        guard SecItemCopyMatching(read as CFDictionary, &value) == errSecSuccess, let bytes = value as? Data else { return nil }
        return String(data: bytes, encoding: .utf8)
    }

    @objc func apiKey(_ call: CAPPluginCall) {
        withPage(call) {
            let base = try self.apiBase(call)
            if let key = call.getString("key") {
                if !key.isEmpty {
                    guard key.range(of: #"\A[\x21-\x7e]{1,4096}\z"#, options: .regularExpression) != nil else { throw PhoneFailure.invalid }
                }
                let gone = SecItemDelete(self.apiItem(base) as CFDictionary)
                guard gone == errSecSuccess || gone == errSecItemNotFound else { throw PhoneFailure.invalid }
                if !key.isEmpty {
                    var item = self.apiItem(base)
                    item[kSecValueData as String] = Data(key.utf8)
                    item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
                    guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw PhoneFailure.invalid }
                }
            }
            call.resolve(["saved": self.apiKeyFor(base) != nil])
        }
    }

    @objc func apiStop(_ call: CAPPluginCall) {
        withPage(call) {
            self.apiTasks.removeValue(forKey: call.getString("id") ?? "")?.cancel()
            call.resolve()
        }
    }

    @objc func apiRequest(_ call: CAPPluginCall) {
        withPage(call) {
            let base = try self.apiBase(call)
            let body = call.getString("body")
            guard let id = call.getString("id"), id.range(of: #"\A[0-9a-f-]{36}\z"#, options: .regularExpression) != nil,
                  self.apiTasks[id] == nil, (body?.utf8.count ?? 0) <= 1024 * 1024, let key = self.apiKeyFor(base),
                  let url = URL(string: base + (body == nil ? "/models" : "/chat/completions"))
            else { throw PhoneFailure.invalid }
            var req = URLRequest(url: url)
            req.timeoutInterval = 180
            req.setValue("Tellurion", forHTTPHeaderField: "User-Agent")
            req.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
            if let body {
                req.httpMethod = "POST"
                req.httpBody = Data(body.utf8)
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            let config = URLSessionConfiguration.ephemeral
            config.httpCookieStorage = nil
            config.urlCredentialStorage = nil
            config.urlCache = nil
            let delegate = ApiRequest(chunk: { [weak self] bytes in
                self?.notifyListeners("apiChunk", data: ["id": id, "data": bytes.base64EncodedString()])
            }, done: { [weak self] status in
                DispatchQueue.main.async {
                    self?.apiTasks.removeValue(forKey: id)
                    if let status { call.resolve(["status": status]) } else { call.reject("OFFLINE") }
                }
            })
            let task = URLSession(configuration: config, delegate: delegate, delegateQueue: nil).dataTask(with: req)
            self.apiTasks[id] = task
            task.resume()
        }
    }
}
