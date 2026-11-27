// ble-scan: tiny CoreBluetooth scanner for Workstation's "passkey by QR code"
// sign-in (WebAuthn hybrid transport). Electron has no passive BLE scanning,
// so the main process runs this helper while the QR code is on screen.
//
// Output, one line each on stdout:
//   state <poweredOn|poweredOff|unauthorized|unsupported|resetting|unknown>
//   auth <allowedAlways|denied|restricted|notDetermined>
//   advert <fff9|fde2> <hex service data>
//   seen <n>        (with --debug: advertisements of any kind seen, every 5 s)
// Each distinct advert payload is printed once. The helper exits when stdin
// closes (the parent went away) or on SIGTERM.
//
// --disclaim: re-launch itself as its own "responsible process", so macOS
// asks for Bluetooth access on behalf of this helper (using the Info.plist
// embedded in the binary) rather than whatever app launched `npm start`.
// Used in development only; the packaged Workstation.app carries the usage
// string itself.
//
// Build: npm run build:ble (see package.json).
import CoreBluetooth
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ line: String) {
  print(line)
}

// MARK: - optional re-launch without responsibility (development)

typealias DisclaimFn = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32

func relaunchDisclaimed() {
  let env = ProcessInfo.processInfo.environment
  guard CommandLine.arguments.contains("--disclaim"), env["WS_BLE_DISCLAIMED"] == nil else { return }
  guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else { return }
  let disclaim = unsafeBitCast(sym, to: DisclaimFn.self)

  var attr: posix_spawnattr_t?
  posix_spawnattr_init(&attr)
  defer { posix_spawnattr_destroy(&attr) }
  _ = disclaim(&attr, 1)

  let path = Bundle.main.executablePath ?? CommandLine.arguments[0]
  let args = [path] + CommandLine.arguments.dropFirst().filter { $0 != "--disclaim" }
  let envList = env.map { "\($0.key)=\($0.value)" } + ["WS_BLE_DISCLAIMED=1"]
  var cargs: [UnsafeMutablePointer<CChar>?] = args.map { s in strdup(s) } + [nil]
  var cenv: [UnsafeMutablePointer<CChar>?] = envList.map { s in strdup(s) } + [nil]
  var pid: pid_t = 0
  let rc = posix_spawn(&pid, path, nil, &attr, &cargs, &cenv)
  if rc != 0 { return } // fall back to running in-process

  // Forward termination to the child and mirror its exit status.
  for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { kill(pid, sig) }
    src.resume()
    signalSources.append(src)
  }
  DispatchQueue.global().async {
    var status: Int32 = 0
    while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
    let termSig = status & 0x7f
    if termSig != 0 {
      // Re-raise so the parent sees the same signal (e.g. a privacy kill).
      signal(termSig, SIG_DFL)
      kill(getpid(), termSig)
    }
    exit((status >> 8) & 0xff)
  }
  dispatchMain()
}

var signalSources: [DispatchSourceSignal] = []

// MARK: - scanner

final class Scanner: NSObject, CBCentralManagerDelegate {
  // 0xFFF9: FIDO's assigned UUID. 0xFDE2: Google's, used by older Android.
  static let uuids: [CBUUID: String] = [CBUUID(string: "FFF9"): "fff9", CBUUID(string: "FDE2"): "fde2"]
  var central: CBCentralManager?
  var seen = Set<Data>()
  var total = 0

  func start() {
    central = CBCentralManager(delegate: self, queue: .main)
  }

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    let state: String
    switch central.state {
    case .poweredOn: state = "poweredOn"
    case .poweredOff: state = "poweredOff"
    case .unauthorized: state = "unauthorized"
    case .unsupported: state = "unsupported"
    case .resetting: state = "resetting"
    default: state = "unknown"
    }
    emit("state \(state)")
    if central.state == .poweredOn {
      // No service filter: the phone's advert carries service data, which
      // CoreBluetooth's service-UUID filter doesn't reliably match.
      central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
    }
  }

  func centralManager(
    _ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
    advertisementData: [String: Any], rssi RSSI: NSNumber
  ) {
    total += 1
    guard let serviceData = advertisementData[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data] else { return }
    for (uuid, name) in Scanner.uuids {
      guard let data = serviceData[uuid], !seen.contains(data) else { continue }
      seen.insert(data)
      emit("advert \(name) \(data.map { String(format: "%02x", $0) }.joined())")
    }
  }
}

if CommandLine.arguments.contains("--version") {
  emit("ble-scan 1")
  exit(0)
}

relaunchDisclaimed()

let auth: String
switch CBManager.authorization {
case .allowedAlways: auth = "allowedAlways"
case .denied: auth = "denied"
case .restricted: auth = "restricted"
default: auth = "notDetermined"
}
emit("auth \(auth)")

// Quit when the parent closes our stdin (or dies).
DispatchQueue.global().async {
  while FileHandle.standardInput.availableData.count > 0 {}
  exit(0)
}
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
signal(SIGTERM, SIG_IGN)
term.setEventHandler { exit(0) }
term.resume()

let scanner = Scanner()
scanner.start()
let debugTimer = DispatchSource.makeTimerSource(queue: .main)
if CommandLine.arguments.contains("--debug") {
  debugTimer.schedule(deadline: .now() + 5, repeating: 5)
  debugTimer.setEventHandler { emit("seen \(scanner.total)") }
  debugTimer.resume()
}
dispatchMain()
