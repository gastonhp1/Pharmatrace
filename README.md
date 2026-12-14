# PharmaTrace

[English](README.en.md) · **Español**

Trazabilidad de medicamentos sobre **Hyperledger Fabric**, desde el laboratorio hasta el paciente, con
monitoreo de la cadena de frío por IoT. Cada lote queda con un historial inmutable de quién lo tuvo y en qué
estado, y cada cargamento con la evidencia firmada de la temperatura a la que viajó.

Es una red **permisionada**: laboratorios, droguerías, farmacias y el regulador son organizaciones conocidas, cada
una con su autoridad certificante, su peer y su copia del chaincode. Nadie paga gas, los precios entre las partes
no se publican, y el regulador co-firma cada operación.

> Prototipo: corre en una red local de Docker y en la CI. No está listo para producción, ver
> [Limitaciones](#limitaciones). La primera versión, sobre Ethereum (Solidity + Hardhat), quedó en
> [gastonhp1/Pharmatrace-evm](https://github.com/gastonhp1/Pharmatrace-evm).

| Parte | Dónde | Qué hace |
| --- | --- | --- |
| Chaincode | [`fabric/chaincode/pharmatrace`](fabric/chaincode/pharmatrace) | Contrato en Go: lotes, cargamentos, dispensa, recall, precios privados y cadena de frío |
| Red | [`fabric/network`](fabric/network) | 4 organizaciones con su Fabric CA, 3 orderers Raft, chaincode como servicio. `network.sh` la levanta y la prueba |
| PKI | [`fabric/docs/PKI.md`](fabric/docs/PKI.md) | Emisión de identidades y runbook: vencimientos, renovar, rotar el TLS de un orderer, revocar con CRL |
| Kubernetes | [`fabric/helm/pharmatrace-network`](fabric/helm/pharmatrace-network) | Chart de Helm de la red; `k8s.sh` la corre en kind (ver [`fabric/docs/KUBERNETES.md`](fabric/docs/KUBERNETES.md)) |
| API | [`backend/`](backend) | REST (Express) sobre el Fabric Gateway SDK; también es el gateway IoT |
| IoT | [`iot/`](iot) | Valija con sensores: formato de lectura, simulador, hardware y modelo de amenazas |
| Firmware | [Pharmatrace-firmware](https://github.com/gastonhp1/Pharmatrace-firmware) | ESP32 de la valija |
| Web | [PharmaTrace-UI](https://github.com/gastonhp1/PharmaTrace-UI) | App React sobre esta API |
| Mobile | [PharmaTrace-mobile](https://github.com/gastonhp1/PharmaTrace-mobile) | Android (Kotlin): login, escaneo del QR y apertura de la PharmaBox por BLE |

## Cómo funciona

```
 Laboratorio ──despacha──▶ Droguería ──despacha──▶ Farmacia ──dispensa──▶ paciente (solo un hash)
   LabMSP                    DistMSP                 FarmaMSP
      └──────────── el Regulador (RegMSP) co-firma todo y es el único que hace recalls ────────────┘
```

- **Lotes.** El laboratorio los registra (GTIN, lote, vencimiento, unidades). Solo avanzan al rol siguiente, en dos
  pasos: quien lo tiene lo **despacha** y el destinatario lo **recibe**. Cada lote tiene su propia política de
  endorsement (*state-based endorsement*): para cambiarlo tienen que firmar los peers de quien lo tiene y del regulador.
- **Unidades.** Quien tiene un lote lo puede **dividir**: 300 de sus 1.000 unidades pasan a un lote nuevo con el mismo
  número de lote, que viaja por su cuenta y apunta al lote del que salió. La farmacia **dispensa** de a pocas
  unidades; el lote queda `DISPENSED` cuando no le queda ninguna.
- **Cargamentos.** Varios lotes del mismo dueño viajan juntos de una org a la siguiente, con una valija. Mientras
  están en el cargamento solo se mueven con él.
- **Precios.** Lo que pagó la droguería al laboratorio lo ven solo esas dos orgs (*private data collection*); el
  resto del canal ve un hash, y el regulador puede comprobar un precio sin verlo.
- **Recall.** Solo el regulador, en cualquier punto antes de la dispensa. Alcanza al lote y a todos los que se
  dividieron de él, estén donde estén: el recall del lote que registró el laboratorio retira el lote entero. Un lote
  retirado no se mueve más.
- **Cadena de frío.** La valija firma cada lectura (ECDSA P-256 en un secure element). El gateway verifica las
  firmas contra la clave registrada en el ledger y ancla una raíz de Merkle por ventana; el chaincode da el
  veredicto (`COMPLIANT` o `COMPROMISED`). Detalle en [`iot/`](iot/README.md).
- **Cuarentena.** Los lotes de un cargamento que llegó con la cadena de frío rota quedan bloqueados
  (`QUARANTINED`): no se despachan ni se dispensan hasta que el regulador los libera o les hace recall.
- **Notificaciones.** El chaincode emite un evento por cada cambio; la API los escucha y avisa a las orgs
  afectadas (un recall, un cargamento que perdió el frío, lotes en cuarentena, un envío en camino) por un feed y
  por webhooks.
- **Verificación pública.** El paciente escanea el código de la caja (GS1 DataMatrix o un QR de GS1 Digital Link)
  y recibe una respuesta en castellano: si el lote está registrado, si fue retirado, si está vencido o en
  cuarentena, si el vencimiento impreso coincide con el registro, cómo viajó y si llegó a una farmacia. No hace
  falta clave.
- **Identidades.** Cada organización emite sus certificados con su propia Fabric CA. El gateway IoT se reconoce
  por un atributo de su certificado (`pharmatrace.role=iot-gateway`) que solo puede poner la CA de su org
  (control de acceso por atributo).

Las reglas completas (quién endosa qué, estados, funciones del chaincode) están en
[`fabric/README.md`](fabric/README.md). Para aprender Fabric con el proyecto: [`fabric/docs/APRENDER.md`](fabric/docs/APRENDER.md).

## Correrlo

Necesitás Linux o WSL2, Docker con Compose v2, `curl`, `jq`, Node 22 y Python 3. En Windows: Docker Desktop con la
integración WSL2, todo desde la terminal de Ubuntu y con el repo clonado dentro de WSL (no en `/mnt/c`).

```bash
cd fabric/network
./network.sh prereq    # binarios de Fabric 3.1.5 y fabric-ca-client en bin/
./network.sh all       # CAs + red + canal + chaincode + smoke test con el CLI de Fabric

cd ../../backend
npm ci
cp .env.example .env   # y poné un API_KEY
npm start              # http://localhost:3001
```

`./network.sh api` hace todo el recorrido por HTTP (lotes, cargamentos, precios privados, dos valijas simuladas,
recall) contra la red levantada. Es lo mismo que corre la CI. `./network.sh pki ...` es el runbook de certificados
(ver [`fabric/docs/PKI.md`](fabric/docs/PKI.md)). `./network.sh down` borra todo.

En Kubernetes, `./k8s.sh all` hace lo mismo en un cluster kind local con el chart de Helm; `./k8s.sh api` y
`./k8s.sh pki-test` corren las mismas pruebas contra el cluster. Ver [`fabric/docs/KUBERNETES.md`](fabric/docs/KUBERNETES.md).

## API

Las lecturas (`GET`) son públicas, salvo los precios. Todo lo demás pide el header `x-api-key` con `API_KEY`,
salvo `/api/auth` y `/api/box`, que usan sesiones por usuario (la app móvil).

La API es **custodial**: tiene una identidad de cada org (los certificados que genera la red) y actúa con la que
corresponde. Despacha como el dueño del lote, recibe como el destinatario y hace el recall como el regulador. En un
consorcio real cada org corre su propia API con solo su identidad.

| Método | Ruta | Body / query |
| --- | --- | --- |
| POST | `/api/batches` | `batchId`, `gtin`, `product`, `lot`, `expiryDate` (YYYY-MM-DD), `quantity` (unidades) |
| GET | `/api/batches/:id` | |
| GET | `/api/batches/:id/history` | Todas las versiones del lote: la cadena de custodia |
| POST | `/api/batches/:id/split` | `newBatchId`, `quantity`. El dueño pasa unidades a un lote nuevo |
| GET | `/api/batches/:id/splits` | Lotes divididos de este; `?all=true`: y de esos (lo que alcanza un recall) |
| POST | `/api/batches/:id/dispatch` | `to` (MSP ID: `DistMSP`, `FarmaMSP`) |
| POST | `/api/batches/:id/receive` | |
| POST | `/api/batches/:id/dispense` | `patientRef` (se guarda solo su SHA-256), `quantity` (opcional: todas las que quedan) |
| GET | `/api/batches/:id/dispensations` | Unidades entregadas a pacientes, de la más vieja a la más nueva |
| POST | `/api/batches/:id/recall` | `reason`. También retira los lotes divididos de este |
| POST | `/api/batches/:id/release` | `reason`. El regulador levanta una cuarentena |
| PUT | `/api/batches/:id/terms` | `buyer`, `unitPrice` (texto, `"1234.50"`), `currency`, `quantity` |
| GET | `/api/batches/:id/terms` | `?leg=manufacturer\|distributor&as=<MSP>` (pide `x-api-key`) |
| POST | `/api/batches/:id/terms/verify` | `leg`, `seller`, `buyer`, `unitPrice`, `currency`, `quantity` → `{ matches }` |
| POST | `/api/cargo` | `cargoId`, `batchIds[]` |
| GET | `/api/cargo/:id` | |
| POST | `/api/cargo/:id/dispatch` | `to` |
| POST | `/api/cargo/:id/receive` | Si el cargamento está monitoreado, primero hay que cerrar el monitoreo |
| POST | `/api/cargo/:id/dissolve` | Deshace un cargamento que no salió |
| POST | `/api/orgs` | `mspId`, `role` (`manufacturer`, `distributor`, `pharmacy`) |
| GET | `/api/orgs/:msp` · `/api/orgs/:msp/batches` | |
| GET | `/api/verify` | Público. `?code=<lo que leyó el escáner>` o `?gtin=&lot=&expiry=YYYY-MM-DD`: el veredicto para el paciente |
| GET | `/api/notifications` | `?org=<MSP>&severity=info\|warning\|critical&limit=50`, las más nuevas primero |
| | `/api/iot/...` | Valijas, políticas, lecturas, anclaje y pruebas: ver [`iot/`](iot/README.md) |
| | `/api/auth/...` · `/api/box/...` | Login de usuarios (sesión Bearer) y tokens de apertura de la PharmaBox para la app móvil: ver [`iot/docs/BOX_UNLOCK.md`](iot/docs/BOX_UNLOCK.md) |

Errores, siempre `{"error": "<motivo>"}`. El chaincode marca sus errores con un código y la API lo traduce:

| HTTP | Código del chaincode | Ejemplos |
| --- | --- | --- |
| 400 | `INVALID` | GTIN o fecha mal formados, precio negativo |
| 401 | | Falta `x-api-key` o es incorrecta |
| 403 | `FORBIDDEN` | No es el dueño, no es el regulador, no es miembro de la colección privada |
| 404 | `NOT_FOUND` | El lote, el cargamento o la org no existen |
| 409 | `CONFLICT` | Ya existe, el lote viaja en un cargamento o está en cuarentena, el destinatario no tiene el rol siguiente, el cargamento todavía se está monitoreando, otra transacción tocó lo mismo (MVCC) |
| 503 | | La red no responde, o faltan las identidades de Fabric, o falta `API_KEY` |

## Notificaciones

La API escucha los eventos del chaincode en el canal (con la identidad del regulador) y se queda con los que
alguien tiene que atender:

| Evento | Severidad | Para quién |
| --- | --- | --- |
| `ColdChainCompromised` | critical | El dueño del cargamento, su destinatario y el regulador |
| `CargoReceived` / `CargoDissolved` con lotes en cuarentena | critical | Quien los tiene y el regulador |
| `BatchRecalled` | critical | Quien tiene el lote y el regulador |
| `BatchReleased` | info | Quien tiene el lote y el regulador |
| `CargoDispatched` / `BatchDispatched` | info | El destinatario |

```bash
curl "localhost:3001/api/notifications?org=DistMSP&severity=critical"
```

Con `WEBHOOK_URLS` cada notificación sale además como un POST con JSON; con `WEBHOOK_SECRET` el body va firmado
en `x-pharmatrace-signature: sha256=<HMAC-SHA256>`. El listener guarda un checkpoint del último evento que
procesó: después de un reinicio o de un corte sigue desde ahí, y un evento repetido no se notifica dos veces. La
entrega por webhook es de mejor esfuerzo (tres intentos): el registro es el feed.

## Verificación para el paciente

`GET /api/verify` acepta lo que trae la caja en cualquiera de sus formas: la cadena que devuelve un lector de
DataMatrix (`]d2` + `01` GTIN, `17` vencimiento AAMMDD, `10` lote...), el texto impreso debajo
(`(01)07791234567898(17)271231(10)L1`) o una URL de GS1 Digital Link. El chaincode busca el lote por GTIN y número
de lote (`LotTrace`, índice `gtin~lot~batch`, con el GTIN llevado a 14 dígitos) y devuelve todos sus lotes y todos
los viajes; la API arma el veredicto (`backend/verify/verdict.js`):

| Código | Estado | Cuándo |
| --- | --- | --- |
| `EXPIRY_MISMATCH` | danger | El vencimiento impreso no es el registrado: posible caja adulterada |
| `RECALLED` | danger | El regulador retiró el lote o una parte de él |
| `EXPIRED` | danger | Ya venció |
| `QUARANTINED` | danger | Viajó con la cadena de frío rota y el regulador todavía no decidió |
| `COLD_CHAIN_BROKEN` | danger | Un tramo con la cadena rota que nadie revisó |
| `NOT_AT_A_PHARMACY` | warning | Según el registro, ninguna parte del lote llegó a una farmacia |
| `NOT_FOUND` | unknown | La red no tiene ese lote |
| `OK` | ok | Nada de lo anterior |

La respuesta trae además cada chequeo con su texto, para mostrarlo tal cual. No incluye IDs internos, precios ni
hashes de pacientes. Está limitada a 30 consultas por minuto por IP (detrás de un ingress, configurá
`TRUST_PROXY` para que la IP sea la del cliente).

Como las unidades no tienen número de serie, la respuesta es sobre el **lote**: si se retiró una parte, cualquier
caja de ese lote da `RECALLED`, porque no hay forma de saber de qué parte salió.

## Tests

```bash
cd fabric/chaincode/pharmatrace && go test ./...   # chaincode
cd backend && npm test                             # API, gateway IoT, firmas, Merkle
python3 -m unittest discover -s iot/simulator      # simulador
cd fabric/network && ./network.sh all && ./network.sh api   # red real, por CLI y por HTTP
```

En la CI, [`fabric.yml`](.github/workflows/fabric.yml) levanta la red completa en cada PR y corre el smoke test,
el recorrido por HTTP, una actualización del chaincode y el runbook de certificados (renovar un peer, rotar el TLS
de un orderer, revocar con CRL). [`ci.yml`](.github/workflows/ci.yml) construye la imagen
de la API, la escanea con Trivy, la firma y la promueve por GitOps. Un tercer job instala el chart de Helm en kind
y corre ahí también el smoke test, el recorrido por HTTP y el runbook de certificados.

## Limitaciones

- **Identidades:** cada org tiene su Fabric CA, pero la API tiene las identidades de todas. Lo correcto es una
  API por org; y las CAs son raíces online sin HSM. Ver [`fabric/docs/PKI.md`](fabric/docs/PKI.md).
- **Notificaciones:** el feed es un archivo que lee un solo proceso de la API, y separa las orgs solo por un
  parámetro: cualquiera puede leer las notificaciones de cualquier org (repiten lo que es público en el canal).
  Todavía no hay push al celular.
- **IoT:** el gateway guarda las lecturas en archivos (un solo proceso); no detecta huecos de datos; la evidencia
  prueba qué se midió, no que el sensor no fuera manipulado. Detalle en [`iot/docs/THREAT_MODEL.md`](iot/docs/THREAT_MODEL.md).
- **Modelo:** la cadena es fija (laboratorio → droguería → farmacia), sin devoluciones. Los lotes se cuentan en
  unidades y se pueden dividir, pero las unidades no tienen número de serie, como pide el sistema de trazabilidad de
  ANMAT. Un recall alcanza hasta 200 lotes de un mismo lote de origen en una transacción; si son más, va por partes.
- **Verificación pública:** responde por lote, no por unidad, así que no detecta una caja clonada de un lote real.
  Los lotes registrados antes del índice por GTIN y lote dan `NOT_FOUND`. El límite de consultas vive en la memoria
  de un proceso.
- **Despliegue:** Docker Compose y kind (Helm). AKS con GitOps es el paso siguiente: falta publicar la imagen del
  chaincode en un registro, exponer gRPC con TLS passthrough y cargar los Secrets de identidades desde Key Vault
  ([`fabric/docs/KUBERNETES.md`](fabric/docs/KUBERNETES.md)). Hasta entonces la API desplegada en el cluster no tiene
  una red a la que conectarse.
- **Hardware:** la app mobile y el firmware de la PharmaBox todavía no se probaron en dispositivos reales.
