"""
Panel de Ventas — versión web
================================
Backend Flask. Sirve la interfaz web y expone una API que:
  - lee facturas (PDF o foto) usando la API de Claude para extraer los datos,
  - guarda todo en una planilla de Google Sheets (persistente, gratis, sin límite de tiempo),
  - genera el Excel final con el mismo diseño (gris topo) que la versión de escritorio.

Variables de entorno necesarias (se configuran en Render, nunca en el código):
  ANTHROPIC_API_KEY          -> tu clave de la API de Anthropic
  GOOGLE_SERVICE_ACCOUNT_JSON -> el contenido completo del JSON de la cuenta de servicio de Google
  SHEET_ID                    -> el ID de la planilla de Google Sheets a usar como base de datos
"""

import io
import json
import os
import re
import uuid
import unicodedata
from datetime import datetime

from flask import Flask, request, jsonify, render_template, send_file

import gspread
from google.oauth2.service_account import Credentials

import anthropic

from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

app = Flask(__name__)

VENDEDORES_HEADERS = ["id", "nombre", "objetivo"]
REGISTROS_HEADERS = [
    "id", "fecha", "vendedorKey", "vendedorNombre", "producto",
    "cantidad", "precio", "descuento", "linea", "factura",
]

MEDALLAS = {1: "🥇", 2: "🥈", 3: "🥉"}

PROMPT_EXTRACCION = """Sos un asistente que extrae datos de facturas comerciales de una cadena minorista.
Analizá la factura adjunta (puede ser PDF o foto/escaneo, y el formato puede variar mucho entre sucursales) y devolvé ÚNICAMENTE un objeto JSON válido, sin texto adicional, sin explicación y sin backticks, con esta estructura exacta:

{
  "vendedor_codigo": "<código o número identificador del vendedor SOLO si figura explícitamente como código/número, o null si no hay un código>",
  "vendedor_nombre": "<nombre y apellido del vendedor si aparece como texto en cualquier parte de la factura (ej. 'Usted fue atendido por: JUAN PEREZ'), normalizado en formato Título, o null si no aparece ningún nombre>",
  "fecha": "<fecha de la factura en formato DD/MM/AAAA, o null si no se encuentra>",
  "items": [
    {
      "producto": "<descripción del producto tal como figura en la factura>",
      "cantidad": <número, sin texto>,
      "precio": <precio unitario numérico, formato estándar con punto decimal, sin separador de miles ni símbolo de moneda>,
      "descuento": <descuento numérico aplicado a esa línea si figura, 0 si no hay>,
      "linea": "<rubro o línea de producto si se puede inferir, si no dejar string vacío>"
    }
  ]
}

El vendedor puede figurar como código/número o como nombre de persona en cualquier parte del comprobante. Completá el campo que corresponda y dejá el otro en null. Si no podés identificar algún dato, usá null (o string vacío para texto) pero mantené siempre la estructura completa. No inventes datos que no estén en la factura."""


# ---------------------------------------------------------------------------
# Conexión a Google Sheets (la "base de datos")
# ---------------------------------------------------------------------------
def get_workbook():
    creds_json = os.environ["GOOGLE_SERVICE_ACCOUNT_JSON"]
    info = json.loads(creds_json)
    scopes = ["https://www.googleapis.com/auth/spreadsheets"]
    creds = Credentials.from_service_account_info(info, scopes=scopes)
    gc = gspread.authorize(creds)
    return gc.open_by_key(os.environ["SHEET_ID"])


def get_or_create_ws(wb, title, headers):
    try:
        ws = wb.worksheet(title)
    except gspread.WorksheetNotFound:
        ws = wb.add_worksheet(title=title, rows=2000, cols=len(headers) + 2)
        ws.append_row(headers)
    return ws


# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------
def parsear_json_laxo(texto):
    limpio = re.sub(r"```json|```", "", texto).strip()
    inicio = limpio.find("{")
    fin = limpio.rfind("}")
    if inicio >= 0 and fin >= 0:
        limpio = limpio[inicio : fin + 1]
    return json.loads(limpio)


def _normalizar(s):
    s = (s or "").strip().lower()
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn")


def resolver_vendedor(vendedores, codigo, nombre_texto):
    if codigo:
        match = next((v for v in vendedores if str(v["id"]) == str(codigo)), None)
        return str(codigo), (match["nombre"] if match else (nombre_texto or f"Código {codigo}"))
    if nombre_texto:
        match = next((v for v in vendedores if _normalizar(v["nombre"]) == _normalizar(nombre_texto)), None)
        return (str(match["id"]) if match else nombre_texto), (match["nombre"] if match else nombre_texto)
    return "sin_asignar", "Sin asignar"


def calcular_resumen(registros):
    mapa = {}
    for r in registros:
        key = r.get("vendedorKey") or "sin_asignar"
        if key not in mapa:
            mapa[key] = {
                "vendedorKey": key,
                "nombre": r.get("vendedorNombre") or "Sin asignar",
                "total": 0.0,
                "items": 0.0,
                "facturas": set(),
            }
        cantidad = float(r.get("cantidad") or 0)
        precio = float(r.get("precio") or 0)
        descuento = float(r.get("descuento") or 0)
        mapa[key]["total"] += cantidad * precio - descuento
        mapa[key]["items"] += cantidad
        mapa[key]["facturas"].add(r.get("factura"))
    resumen = list(mapa.values())
    for v in resumen:
        v["facturas"] = len(v["facturas"])
    resumen.sort(key=lambda v: v["total"], reverse=True)
    return resumen


# ---------------------------------------------------------------------------
# Rutas de la interfaz
# ---------------------------------------------------------------------------
@app.route("/")
def index():
    return render_template("index.html")


# ---------------------------------------------------------------------------
# API: vendedores
# ---------------------------------------------------------------------------
@app.route("/api/vendedores", methods=["GET"])
def api_listar_vendedores():
    wb = get_workbook()
    ws = get_or_create_ws(wb, "vendedores", VENDEDORES_HEADERS)
    return jsonify(ws.get_all_records())


@app.route("/api/vendedores", methods=["POST"])
def api_guardar_vendedor():
    data = request.json or {}
    codigo = str(data.get("id", "")).strip()
    nombre = str(data.get("nombre", "")).strip()
    objetivo = data.get("objetivo", 0) or 0
    if not codigo or not nombre:
        return jsonify({"error": "Faltan código o nombre"}), 400

    wb = get_workbook()
    ws = get_or_create_ws(wb, "vendedores", VENDEDORES_HEADERS)
    filas = ws.get_all_records()
    for i, f in enumerate(filas, start=2):
        if str(f["id"]) == codigo:
            ws.update(f"A{i}:C{i}", [[codigo, nombre, objetivo]])
            return jsonify({"ok": True})
    ws.append_row([codigo, nombre, objetivo])
    return jsonify({"ok": True})


@app.route("/api/vendedores/<vendedor_id>", methods=["DELETE"])
def api_eliminar_vendedor(vendedor_id):
    wb = get_workbook()
    ws = get_or_create_ws(wb, "vendedores", VENDEDORES_HEADERS)
    filas = ws.get_all_records()
    for i, f in enumerate(filas, start=2):
        if str(f["id"]) == str(vendedor_id):
            ws.delete_rows(i)
            break
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# API: registros (ventas)
# ---------------------------------------------------------------------------
@app.route("/api/registros", methods=["GET"])
def api_listar_registros():
    wb = get_workbook()
    ws = get_or_create_ws(wb, "registros", REGISTROS_HEADERS)
    return jsonify(ws.get_all_records())


@app.route("/api/registros", methods=["POST"])
def api_agregar_registros():
    nuevas = (request.json or {}).get("filas", [])
    wb = get_workbook()
    ws_v = get_or_create_ws(wb, "vendedores", VENDEDORES_HEADERS)
    vendedores = ws_v.get_all_records()
    ws_r = get_or_create_ws(wb, "registros", REGISTROS_HEADERS)

    filas_insertar = []
    for it in nuevas:
        clave, nombre = resolver_vendedor(vendedores, it.get("vendedorCodigo", ""), it.get("vendedorNombre", ""))
        filas_insertar.append(
            [
                str(uuid.uuid4()),
                it.get("fecha", ""),
                clave,
                nombre,
                it.get("producto", ""),
                float(it.get("cantidad") or 0),
                float(it.get("precio") or 0),
                float(it.get("descuento") or 0),
                it.get("linea", ""),
                it.get("factura", ""),
            ]
        )
    if filas_insertar:
        ws_r.append_rows(filas_insertar)
    return jsonify({"ok": True, "agregados": len(filas_insertar)})


@app.route("/api/registros/<registro_id>", methods=["DELETE"])
def api_eliminar_registro(registro_id):
    wb = get_workbook()
    ws = get_or_create_ws(wb, "registros", REGISTROS_HEADERS)
    filas = ws.get_all_records()
    for i, f in enumerate(filas, start=2):
        if str(f["id"]) == str(registro_id):
            ws.delete_rows(i)
            break
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# API: lectura de facturas con IA
# ---------------------------------------------------------------------------
@app.route("/api/leer-factura", methods=["POST"])
def api_leer_factura():
    archivo = request.files.get("archivo")
    if not archivo:
        return jsonify({"error": "No se recibió ningún archivo"}), 400

    nombre_archivo = archivo.filename or "factura"
    data_bytes = archivo.read()
    b64 = base64_encode(data_bytes)
    es_pdf = nombre_archivo.lower().endswith(".pdf")

    if es_pdf:
        bloque = {"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": b64}}
    else:
        media_type = archivo.mimetype or "image/jpeg"
        bloque = {"type": "image", "source": {"type": "base64", "media_type": media_type, "data": b64}}

    try:
        client = anthropic.Anthropic()
        respuesta = client.messages.create(
            model="claude-sonnet-5",
            max_tokens=1500,
            messages=[{"role": "user", "content": [bloque, {"type": "text", "text": PROMPT_EXTRACCION}]}],
        )
        texto = "".join(b.text for b in respuesta.content if b.type == "text")
        datos = parsear_json_laxo(texto)
    except Exception as e:
        return jsonify({"error": f"No se pudo leer la factura: {e}"}), 500

    items = datos.get("items") or []
    items_norm = [
        {
            "producto": it.get("producto", ""),
            "cantidad": it.get("cantidad", 0),
            "precio": it.get("precio", 0),
            "descuento": it.get("descuento", 0),
            "linea": it.get("linea", ""),
        }
        for it in items
    ] or [{"producto": "", "cantidad": 1, "precio": 0, "descuento": 0, "linea": ""}]

    return jsonify(
        {
            "fileName": nombre_archivo,
            "fecha": datos.get("fecha") or "",
            "vendedorCodigo": str(datos.get("vendedor_codigo") or ""),
            "vendedorNombre": datos.get("vendedor_nombre") or "",
            "items": items_norm,
        }
    )


def base64_encode(data_bytes):
    import base64

    return base64.b64encode(data_bytes).decode("utf-8")


# ---------------------------------------------------------------------------
# API: exportar a Excel
# ---------------------------------------------------------------------------
@app.route("/api/exportar")
def api_exportar_excel():
    wb_gs = get_workbook()
    registros = get_or_create_ws(wb_gs, "registros", REGISTROS_HEADERS).get_all_records()
    vendedores = get_or_create_ws(wb_gs, "vendedores", VENDEDORES_HEADERS).get_all_records()
    objetivos = {str(v["id"]): float(v.get("objetivo") or 0) for v in vendedores}
    resumen = calcular_resumen(registros)

    HEADER_FILL = "78716C"
    TITLE_FILL = "44403C"
    STRIPE_FILL = "F5F5F4"
    GREEN_FILL = "D1FAE5"
    AMBER_FILL = "FEF3C7"
    ROSE_FILL = "FFE4E6"
    lado = Side(style="thin", color="D6D3D1")
    borde = Border(top=lado, bottom=lado, left=lado, right=lado)

    wb_out = Workbook()
    wb_out.remove(wb_out.active)

    def armar_hoja(nombre, titulo, headers, filas, col_widths, money_cols=None, fill_por_fila=None):
        money_cols = money_cols or []
        ws = wb_out.create_sheet(nombre)
        ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=len(headers))
        celda_t = ws.cell(row=1, column=1, value=titulo)
        celda_t.font = Font(bold=True, size=14, color="FFFFFF")
        celda_t.fill = PatternFill("solid", fgColor=TITLE_FILL)
        celda_t.alignment = Alignment(horizontal="left", vertical="center", indent=1)
        ws.row_dimensions[1].height = 26

        for c, h in enumerate(headers, 1):
            celda = ws.cell(row=2, column=c, value=h)
            celda.font = Font(bold=True, color="FFFFFF")
            celda.fill = PatternFill("solid", fgColor=HEADER_FILL)
            celda.alignment = Alignment(horizontal="center", vertical="center")
            celda.border = borde

        for r_idx, fila in enumerate(filas, 3):
            fill_fila = fill_por_fila(fila) if fill_por_fila else (STRIPE_FILL if r_idx % 2 == 0 else None)
            for c_idx, valor in enumerate(fila, 1):
                celda = ws.cell(row=r_idx, column=c_idx, value=valor)
                celda.border = borde
                if fill_fila:
                    celda.fill = PatternFill("solid", fgColor=fill_fila)
                if c_idx in money_cols and isinstance(valor, (int, float)):
                    celda.number_format = '"$"#,##0'

        for c, w in enumerate(col_widths, 1):
            ws.column_dimensions[get_column_letter(c)].width = w
        ws.freeze_panes = "A3"
        ultima_fila = 2 + len(filas) if filas else 2
        ws.auto_filter.ref = f"A2:{get_column_letter(len(headers))}{ultima_fila}"
        return ws

    fecha_hoy = datetime.now().strftime("%d/%m/%Y")

    filas_ranking = []
    for idx, v in enumerate(resumen, 1):
        objetivo = objetivos.get(v["vendedorKey"], 0)
        estado = "Sin objetivo" if not objetivo else ("Objetivo cumplido" if v["total"] >= objetivo else "En camino")
        filas_ranking.append([MEDALLAS.get(idx, idx), v["nombre"], v["total"], objetivo or "", estado])

    def fill_ranking(fila):
        if fila[4] == "Objetivo cumplido":
            return GREEN_FILL
        if fila[4] == "En camino":
            return AMBER_FILL
        return None

    armar_hoja(
        "Ranking",
        f"Ranking de vendedores — {fecha_hoy}",
        ["Puesto", "Vendedor", "Total vendido", "Objetivo", "Estado"],
        filas_ranking,
        [10, 26, 18, 16, 18],
        money_cols=[3, 4],
        fill_por_fila=fill_ranking,
    )

    filas_resumen = []
    for v in resumen:
        objetivo = objetivos.get(v["vendedorKey"], 0)
        pct = (v["total"] / objetivo * 100) if objetivo else None
        filas_resumen.append(
            [v["vendedorKey"], v["nombre"], v["total"], v["items"], v["facturas"], objetivo or "", f"{pct:.1f}%" if pct is not None else ""]
        )

    def fill_resumen(fila):
        if not fila[6]:
            return None
        pct = float(str(fila[6]).replace("%", ""))
        if pct >= 100:
            return GREEN_FILL
        if pct >= 70:
            return AMBER_FILL
        return ROSE_FILL

    armar_hoja(
        "Resumen por vendedor",
        f"Resumen por vendedor — {fecha_hoy}",
        ["Código/alias", "Vendedor", "Total vendido", "Unidades", "Facturas", "Objetivo", "% objetivo"],
        filas_resumen,
        [14, 24, 16, 10, 10, 14, 12],
        money_cols=[3, 6],
        fill_por_fila=fill_resumen,
    )

    filas_detalle = []
    for r in registros:
        cantidad = float(r.get("cantidad") or 0)
        precio = float(r.get("precio") or 0)
        descuento = float(r.get("descuento") or 0)
        filas_detalle.append(
            [
                r.get("fecha", ""),
                r.get("vendedorKey", ""),
                r.get("vendedorNombre", ""),
                r.get("producto", ""),
                r.get("linea", ""),
                cantidad,
                precio,
                descuento,
                cantidad * precio - descuento,
                r.get("factura", ""),
            ]
        )

    armar_hoja(
        "Detalle de ventas",
        f"Detalle de ventas — {fecha_hoy}",
        ["Fecha", "Código/alias", "Vendedor", "Producto", "Línea", "Cantidad", "Precio unitario", "Descuento", "Subtotal", "Factura"],
        filas_detalle,
        [12, 14, 22, 28, 16, 10, 14, 12, 14, 20],
        money_cols=[7, 8, 9],
    )

    buffer = io.BytesIO()
    wb_out.save(buffer)
    buffer.seek(0)
    nombre_archivo = f"ventas_{datetime.now().strftime('%Y-%m-%d')}.xlsx"
    return send_file(
        buffer,
        as_attachment=True,
        download_name=nombre_archivo,
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


if __name__ == "__main__":
    app.run(debug=True, port=int(os.environ.get("PORT", 5000)))
