# Bot de stickers para WhatsApp

Este bot convierte videos recibidos en grupos en stickers animados con sonido, enviados como un solo mensaje cuando el video tiene audio. Procesa hasta los primeros ocho segundos de cada video.

## Requisitos

- Node.js 20 o superior y npm.
- Una cuenta de WhatsApp para vincular al bot. Es recomendable usar un número dedicado.
- FFmpeg y FFprobe disponibles en el `PATH`. FFmpeg debe estar compilado con los codificadores `libwebp` y `libopus`. Compruébalo con:

  ```bash
  ffmpeg -hide_banner -encoders | grep -E 'libwebp|libopus'
  ```

  Deben aparecer ambos. Tener instalado FFmpeg no garantiza que incluya todos los codificadores: instala una compilación que los incluya si falta alguno.

Puedes indicar la ubicación de un ejecutable concreto en el archivo opcional `config.local.json` de esta carpeta:

```json
{
  "FFMPEG_PATH": "/ruta/a/ffmpeg"
}
```

Las variables de entorno tienen prioridad sobre este archivo. En este equipo se puede utilizar `/Applications/BlueStacks.app/Contents/MacOS/ffmpeg`; para ello debe mantenerse instalada la aplicación BlueStacks. Si cambias de equipo o eliminas la aplicación, configura otra compilación compatible. No compartas `config.local.json` si contiene rutas privadas.

## Instalación y vinculación

Desde esta carpeta, ejecuta:

```bash
npm ci
npm start
```

Cuando aparezca el QR en la terminal, abre WhatsApp en el teléfono de la cuenta del bot, entra en **Ajustes → Dispositivos vinculados → Vincular un dispositivo** y escanea el código. Después añade la cuenta del bot al grupo en el que quieres usarlo. Los demás participantes no necesitan escanearlo.

Si el QR se muestra dividido en los registros de Railway, puedes usar vinculación con código. En las variables del servicio configura `PAIRING_PHONE` con el número de la cuenta del bot en formato internacional, solo dígitos (por ejemplo, `51912345678`), y despliega de nuevo. En **Deploy Logs** aparecerá un código de vinculación; introdúcelo en WhatsApp desde **Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono**. Usa el código vigente y mantenlo privado, igual que el QR. El bot solicita el código solo cuando necesita vincular una sesión nueva; sin `PAIRING_PHONE` mantiene el método QR.

Si WhatsApp rechaza el código, puedes probar con el QR sin servicios externos. Configura `PAIRING_QR_TEXT=1` en Railway y aplica el despliegue. En tu laptop, desde la carpeta del proyecto, ejecuta `npm run qr:local`. Copia de los registros privados de Railway la línea más reciente que empieza por `QR_VINCULACION=` y pégala en el programa local: el texto no se mostrará mientras lo pegas. Escanea inmediatamente el QR que aparece en la terminal con WhatsApp. Esta opción tiene prioridad sobre `PAIRING_PHONE`; si desactivas la variable más adelante, ten en cuenta que un nuevo despliegue puede borrar la sesión si no tienes almacenamiento persistente configurado.

La línea `QR_VINCULACION` contiene datos privados de vinculación: no la envíes a nadie ni la pegues en páginas web. Cada QR caduca y se reemplaza por uno nuevo, así que usa el más reciente.

En Railway, una sesión guardada solo sobrevive a nuevos despliegues si está en un volumen persistente configurado para la ruta que usa el bot. La configuración de volúmenes de `compose.yaml` es para Docker Compose y no se aplica automáticamente en Railway.

El proceso debe permanecer activo para que el bot responda. Deténlo con `Ctrl+C` y vuelve a iniciarlo con `npm start`. La carpeta `auth_info` contiene la sesión: guárdala de forma privada y no la compartas ni la subas a un repositorio. Si se elimina o la sesión se cierra, tendrás que vincularla de nuevo.

## Uso en el grupo

Un participante puede enviar un video con el texto `!sticker` o `/sticker` como pie, o responder a un video ya enviado con cualquiera de esos comandos. El bot devolverá un sticker con sonido si el video tiene audio, o un sticker normal si no lo tiene. También puedes usarlo desde la cuenta vinculada al bot dentro del grupo.

Mientras trabaja, el bot responde «Generando....» y actualiza ese aviso cuando termina. Si hay un problema o se alcanza un límite, indica qué ocurrió.

Los stickers con sonido utilizan un formato reciente que todavía no está implementado directamente en Baileys. Esta integración es experimental y su reproducción depende de la versión de WhatsApp del destinatario; se debe probar en dispositivos compatibles. La estructura se basa en las observaciones del [proyecto Baileys](https://github.com/WhiskeySockets/Baileys/issues/2932).

El bot solo atiende comandos en grupos. Sin `BOT_GROUP_ID`, atenderá a cualquier grupo al que se añada. Para restringirlo a uno solo, envía un comando válido en ese grupo y busca su identificador en la consola del bot. Después reinicia el bot con ese valor, por ejemplo:

```bash
BOT_GROUP_ID='1234567890@g.us' npm start
```

Sustituye el identificador del ejemplo por el que aparezca en tu consola.

## Límites y configuración

Los valores predeterminados son deliberadamente conservadores. Los límites se aplican al procesar las solicitudes y persisten entre reinicios; el conteo de un usuario es compartido entre todos los grupos. Se consume una solicitud aunque la conversión falle.

| Variable de entorno | Valor predeterminado | Significado |
| --- | --- | --- |
| `MAX_USER_DAILY` | `10` | Máximo de solicitudes por usuario en una ventana móvil de 24 horas. |
| `MAX_GROUP_REQUESTS` | `80` | Máximo de solicitudes por grupo en una ventana móvil de 6 horas. |
| `USER_COOLDOWN_SECONDS` | `60` | Tiempo mínimo entre solicitudes de un mismo usuario. |
| `MAX_VIDEO_MB` | `20` | Tamaño máximo permitido del video, en MB. |
| `MAX_CONCURRENT_JOBS` | `1` | Máximo de conversiones simultáneas. |
| `FFMPEG_TIMEOUT_SECONDS` | `60` | Tiempo máximo de ejecución de cada proceso FFmpeg, en segundos. |
| `BOT_GROUP_ID` | Sin valor | Si se establece, restringe el bot a ese identificador de grupo. |
| `PAIRING_PHONE` | Sin valor | Activa la vinculación por código para el número indicado en formato internacional, solo dígitos. |
| `PAIRING_QR_TEXT` | Sin valor | Con `1`, activa la salida de QR en una sola línea para dibujarlo localmente, incluso si se configuró `PAIRING_PHONE`. |
| `FFMPEG_PATH` | `ffmpeg` | Ruta al ejecutable FFmpeg, si no quieres usar el del `PATH`. |
| `FFPROBE_PATH` | `ffprobe` | Ruta al ejecutable FFprobe, si no quieres usar el del `PATH`. |

Por ejemplo, en macOS o Linux puedes arrancar el bot con límites diferentes así:

```bash
MAX_USER_DAILY=3 MAX_GROUP_REQUESTS=20 USER_COOLDOWN_SECONDS=120 npm start
```

Los límites reducen el uso excesivo, pero no garantizan que WhatsApp no restrinja la cuenta. Baileys es una biblioteca no oficial; usa el bot de manera responsable y evita el envío masivo o no solicitado. Consulta la [documentación de Baileys](https://github.com/WhiskeySockets/Baileys) y las condiciones de WhatsApp.

## Pruebas

```bash
npm test
```

El bot procesa los videos que recibe y necesita escribir archivos temporales durante la conversión. Elimina esos archivos después de procesarlos. Los datos de límites se guardan en `data/usage.json` y contienen identificadores necesarios para controlar el uso; trátalos como información privada y no los compartas.
