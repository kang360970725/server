import Foundation
import Security
import Darwin

let key: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "cn.lmsdclub.bluecat.sqb.verify",
    kSecAttrAccount as String: "merchant-login"
]
func stop(_ reason: String) -> Never {
    FileHandle.standardError.write(Data((reason+"\n").utf8))
    exit(1)
}
let mode = CommandLine.arguments.last
if mode == "configure" {
    guard isatty(STDIN_FILENO) != 0 else { stop("请在本机终端配置") }
    print("蓝猫 · 收钱吧流水验证\n账号和密码只保存到本机登录钥匙串，仅供此工具登录 https://s.shouqianba.com/login 使用。\n请先阅读 https://www.shouqianba.com/privacy.html\n若同意《收钱吧隐私政策》并授权工具在登录时勾选该项，输入 YES 继续。其他输入将取消。")
    guard readLine() == "YES" else { stop("已取消") }
    print("收钱吧商户后台账号")
    guard let account = readLine()?.trimmingCharacters(in: .whitespacesAndNewlines), !account.isEmpty,
          let raw = getpass("商户后台密码（输入不显示，回车确认） "), raw.pointee != 0 else { stop("账号或密码为空") }
    let password = String(cString: raw)
    guard let again = getpass("再次输入密码 "), String(cString: again) == password else { stop("两次密码不一致") }
    let data = try JSONSerialization.data(withJSONObject: ["account":account, "password":password, "consent":"https://www.shouqianba.com/privacy.html"])
    let attrs = [kSecValueData as String: data]
    var status = SecItemUpdate(key as CFDictionary, attrs as CFDictionary)
    if status == errSecItemNotFound {
        status = SecItemAdd(key.merging(attrs){_,v in v} as CFDictionary, nil)
    }
    guard status == errSecSuccess else { stop("无法保存到钥匙串") }
    print("配置成功。请回复已配置，无需发送密码。")
} else if mode == "read" && isatty(STDOUT_FILENO) == 0 {
    var query = key
    query[kSecReturnData as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
          let data = result as? Data else { stop("未配置或钥匙串不可用") }
    FileHandle.standardOutput.write(data)
} else if mode == "status" {
    var query = key
    query[kSecReturnAttributes as String] = true
    var result: CFTypeRef?
    print(SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess ? "已配置" : "未配置或钥匙串不可用")
} else { stop("请使用配置入口") }
