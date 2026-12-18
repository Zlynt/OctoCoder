// Explains the macOS Keychain password prompt before it appears.
//
// safeStorage keeps its encryption key in the Keychain item "OctoCoder Safe Storage". macOS asks for the
// user's login password when a copy of the app with a different code signature than the one that
// created the item uses it, in a dialog whose text no app can change. So, just before the first use of
// the key by a signing identity that has not had this explanation yet, OctoCoder says what is about to
// be asked and why.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { app, dialog } from 'electron'

interface Text {
  message: string
  detail: string
  button: string
}

const TEXT: Record<string, Text> = {
  en: {
    message: 'macOS may now ask for your password',
    detail:
      'OctoCoder keeps your sign-ins to MCP servers (their OAuth tokens) encrypted. The encryption key is stored in your Mac\'s Keychain under the name "OctoCoder Safe Storage".\n\n' +
      'To let this copy of OctoCoder use that key, macOS may ask for your Mac login password. The password goes to macOS; OctoCoder never sees it. Choose "Always Allow" so you are not asked again.\n\n' +
      'macOS asks again when OctoCoder is signed differently, for example a build from another source. If you deny access, you will need to sign in to those MCP servers again.',
    button: 'Continue'
  },
  pt: {
    message: 'O macOS poderá pedir a sua palavra-passe',
    detail:
      'O OctoCoder guarda as suas sessões nos servidores MCP (os tokens OAuth) encriptadas. A chave de encriptação está guardada no Porta-chaves do Mac com o nome "OctoCoder Safe Storage".\n\n' +
      'Para que esta cópia do OctoCoder possa usar essa chave, o macOS poderá pedir a palavra-passe de início de sessão do Mac. A palavra-passe vai para o macOS; o OctoCoder nunca a vê. Escolha "Permitir sempre" para não voltar a ser questionado.\n\n' +
      'O macOS volta a perguntar quando o OctoCoder tem uma assinatura diferente, por exemplo uma versão de outra origem. Se recusar o acesso, terá de voltar a iniciar sessão nesses servidores MCP.',
    button: 'Continuar'
  },
  es: {
    message: 'Es posible que macOS te pida la contraseña',
    detail:
      'OctoCoder guarda cifradas tus sesiones en los servidores MCP (sus tokens OAuth). La clave de cifrado está en el Llavero del Mac con el nombre "OctoCoder Safe Storage".\n\n' +
      'Para que esta copia de OctoCoder pueda usar esa clave, macOS puede pedirte la contraseña de inicio de sesión del Mac. La contraseña va a macOS; OctoCoder nunca la ve. Elige "Permitir siempre" para que no te lo vuelva a preguntar.\n\n' +
      'macOS vuelve a preguntar cuando OctoCoder tiene otra firma, por ejemplo una versión de otro origen. Si deniegas el acceso, tendrás que volver a iniciar sesión en esos servidores MCP.',
    button: 'Continuar'
  },
  fr: {
    message: 'macOS va peut-être vous demander votre mot de passe',
    detail:
      'OctoCoder conserve chiffrées vos connexions aux serveurs MCP (leurs jetons OAuth). La clé de chiffrement est enregistrée dans le trousseau du Mac sous le nom « OctoCoder Safe Storage ».\n\n' +
      'Pour que cette copie d\'OctoCoder puisse utiliser cette clé, macOS peut demander le mot de passe de session du Mac. Le mot de passe est transmis à macOS ; OctoCoder ne le voit jamais. Choisissez « Toujours autoriser » pour ne plus être sollicité.\n\n' +
      'macOS redemande lorsque OctoCoder est signé différemment, par exemple une version d\'une autre provenance. Si vous refusez l\'accès, vous devrez vous reconnecter à ces serveurs MCP.',
    button: 'Continuer'
  },
  de: {
    message: 'macOS fragt eventuell nach Ihrem Passwort',
    detail:
      'OctoCoder speichert Ihre Anmeldungen bei MCP-Servern (deren OAuth-Tokens) verschlüsselt. Der Schlüssel liegt im Schlüsselbund des Mac unter dem Namen „OctoCoder Safe Storage".\n\n' +
      'Damit diese Kopie von OctoCoder den Schlüssel verwenden darf, fragt macOS eventuell nach Ihrem Mac-Anmeldepasswort. Das Passwort geht an macOS; OctoCoder sieht es nie. Wählen Sie „Immer erlauben", damit Sie nicht erneut gefragt werden.\n\n' +
      'macOS fragt erneut, wenn OctoCoder anders signiert ist, etwa bei einer Version aus einer anderen Quelle. Wenn Sie den Zugriff verweigern, müssen Sie sich bei diesen MCP-Servern erneut anmelden.',
    button: 'Fortfahren'
  },
  uk: {
    message: 'macOS може попросити ваш пароль',
    detail:
      'OctoCoder зберігає ваші входи на MCP-сервери (їхні токени OAuth) у зашифрованому вигляді. Ключ шифрування зберігається у Зв\'язці ключів Mac під назвою «OctoCoder Safe Storage».\n\n' +
      'Щоб ця копія OctoCoder могла використати ключ, macOS може попросити пароль входу в Mac. Пароль отримує macOS; OctoCoder його ніколи не бачить. Виберіть «Завжди дозволяти», щоб вас більше не питали.\n\n' +
      'macOS питає знову, коли OctoCoder має інший підпис, наприклад збірка з іншого джерела. Якщо ви відмовите в доступі, доведеться знову увійти на ці MCP-сервери.',
    button: 'Продовжити'
  }
}

function text(): Text {
  for (const tag of [...app.getPreferredSystemLanguages(), app.getLocale()]) {
    const t = TEXT[tag.slice(0, 2).toLowerCase()]
    if (t) return t
  }
  return TEXT.en
}

/**
 * Who macOS thinks this copy of the app is: its designated requirement (the signing certificate for a
 * signed build, the exact binary's hash for an ad-hoc one). A different identity means a new prompt.
 */
function signingIdentity(): string {
  const exe = app.getPath('exe')
  const out = spawnSync('codesign', ['-d', '-r-', exe], { encoding: 'utf8', timeout: 5000 })
  const designated = `${out.stdout ?? ''}${out.stderr ?? ''}`.match(/designated => (.+)/)?.[1]
  return designated?.trim() || `${exe}|${app.getVersion()}`
}

let done = false

/**
 * Call right before safeStorage first decrypts or encrypts in this run. On macOS, the first time a
 * signing identity gets here, it explains the Keychain prompt that may follow. Shown at most once per run.
 */
export function explainKeychainAccess(): void {
  if (done || process.platform !== 'darwin') return
  done = true
  const file = path.join(app.getPath('userData'), 'keychain-notice.json')
  const identity = signingIdentity()
  try {
    const seen = JSON.parse(fs.readFileSync(file, 'utf8')) as { identities?: string[] }
    if (seen.identities?.includes(identity)) return
  } catch {
    // never shown
  }
  const t = text()
  dialog.showMessageBoxSync({ type: 'info', message: t.message, detail: t.detail, buttons: [t.button] })
  try {
    let identities: string[] = []
    try {
      identities = (JSON.parse(fs.readFileSync(file, 'utf8')) as { identities?: string[] }).identities ?? []
    } catch {
      // first one
    }
    fs.writeFileSync(file, JSON.stringify({ identities: [...identities, identity].slice(-20) }))
  } catch (err) {
    console.error('Could not save the keychain notice state:', (err as Error).message)
  }
}
