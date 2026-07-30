// ---------------------------------------------------------------------------
// Estado en memoria (la fuente de verdad real es Google Sheets, vía la API)
// ---------------------------------------------------------------------------
let vendedores = [];
let registros = [];
let pendientes = []; // facturas leídas, esperando revisión/confirmación

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
function money(n) {
  n = Number(n) || 0;
  return "$ " + n.toLocaleString("es-AR", { maximumFractionDigits: 0 });
}

function uid() {
  return Math.random().toString(36).slice(2) + Date.now();
}

function normalizar(s) {
  return (s || "")
    .toString()
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function resolverVendedor(codigo, nombreTexto) {
  if (codigo) {
    const m = vendedores.find((v) => String(v.id) === String(codigo));
    return { key: String(codigo), nombre: m ? m.nombre : nombreTexto || `Código ${codigo}` };
  }
  if (nombreTexto) {
    const m = vendedores.find((v) => normalizar(v.nombre) === normalizar(nombreTexto));
    return { key: m ? String(m.id) : nombreTexto, nombre: m ? m.nombre : nombreTexto };
  }
  return { key: "sin_asignar", nombre: "Sin asignar" };
}

function calcularResumen() {
  const mapa = {};
  for (const r of registros) {
    const key = r.vendedorKey || "sin_asignar";
    if (!mapa[key]) {
      mapa[key] = { vendedorKey: key, nombre: r.vendedorNombre || "Sin asignar", total: 0, items: 0, facturas: new Set() };
    }
    const cantidad = Number(r.cantidad) || 0;
    const precio = Number(r.precio) || 0;
    const descuento = Number(r.descuento) || 0;
    mapa[key].total += cantidad * precio - descuento;
    mapa[key].items += cantidad;
    mapa[key].facturas.add(r.factura);
  }
  return Object.values(mapa)
    .map((v) => ({ ...v, facturas: v.facturas.size }))
    .sort((a, b) => b.total - a.total);
}

function objetivoDe(key) {
  const v = vendedores.find((x) => String(x.id) === String(key));
  return v ? Number(v.objetivo) || 0 : 0;
}

// ---------------------------------------------------------------------------
// Carga de datos desde el backend
// ---------------------------------------------------------------------------
async function cargarTodo() {
  const [rv, rr] = await Promise.all([fetch("/api/vendedores"), fetch("/api/registros")]);
  vendedores = await rv.json();
  registros = await rr.json();
  renderPanel();
  renderVendedores();
  renderRecientes();
  document.getElementById("contador-items").textContent = `${registros.length} ítems cargados`;
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("activo"));
    document.querySelectorAll(".tab-contenido").forEach((s) => s.classList.remove("activo"));
    btn.classList.add("activo");
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add("activo");
  });
});

// ---------------------------------------------------------------------------
// Cargar factura
// ---------------------------------------------------------------------------
const inputArchivos = document.getElementById("input-archivos");
const progresoWrap = document.getElementById("progreso-carga");
const progresoTexto = progresoWrap.querySelector(".progreso-texto");
const progresoBarra = progresoWrap.querySelector(".barra-relleno");
const listaPendientes = document.getElementById("lista-pendientes");

inputArchivos.addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;
  progresoWrap.classList.remove("oculto");

  for (let i = 0; i < files.length; i++) {
    progresoTexto.textContent = `Leyendo factura ${i + 1} de ${files.length}...`;
    progresoBarra.style.width = `${(i / files.length) * 100}%`;
    await leerFactura(files[i]);
  }
  progresoBarra.style.width = "100%";
  progresoTexto.textContent = `Listo. ${files.length} factura(s) procesada(s).`;
  setTimeout(() => progresoWrap.classList.add("oculto"), 2000);
  inputArchivos.value = "";
});

async function leerFactura(file) {
  const formData = new FormData();
  formData.append("archivo", file);
  try {
    const resp = await fetch("/api/leer-factura", { method: "POST", body: formData });
    const datos = await resp.json();
    if (datos.error) {
      pendientes.push({
        id: uid(),
        fileName: file.name,
        fecha: "",
        vendedorCodigo: "",
        vendedorNombre: "",
        items: [{ producto: "", cantidad: 1, precio: 0, descuento: 0, linea: "" }],
        error: datos.error,
      });
    } else {
      pendientes.push({ id: uid(), ...datos });
    }
  } catch (err) {
    pendientes.push({
      id: uid(),
      fileName: file.name,
      fecha: "",
      vendedorCodigo: "",
      vendedorNombre: "",
      items: [{ producto: "", cantidad: 1, precio: 0, descuento: 0, linea: "" }],
      error: String(err),
    });
  }
  renderPendientes();
}

function renderPendientes() {
  listaPendientes.innerHTML = "";
  for (const p of pendientes) {
    const card = document.createElement("div");
    card.className = "tarjeta-pendiente";
    card.innerHTML = `
      <div class="pendiente-header">
        <div class="pendiente-nombre-archivo">📄 ${p.fileName}</div>
        <button class="btn-icono" data-accion="descartar" data-id="${p.id}">✕</button>
      </div>
      ${p.error ? `<div class="aviso-error">No se pudo leer automáticamente: ${p.error}. Completá los datos a mano.</div>` : ""}
      <div class="grid-3">
        <div class="campo">
          <label>Fecha</label>
          <input type="text" data-campo="fecha" data-id="${p.id}" value="${p.fecha || ""}" placeholder="DD/MM/AAAA" />
        </div>
        <div class="campo">
          <label>Código vendedor</label>
          <input type="text" data-campo="vendedorCodigo" data-id="${p.id}" value="${p.vendedorCodigo || ""}" />
        </div>
        <div class="campo">
          <label>Nombre vendedor</label>
          <input type="text" data-campo="vendedorNombre" data-id="${p.id}" value="${p.vendedorNombre || ""}" />
          <div class="resuelto">${resolverVendedor(p.vendedorCodigo, p.vendedorNombre).nombre}</div>
        </div>
      </div>
      <table class="tabla-simple">
        <thead><tr><th>Producto</th><th>Cant.</th><th>Precio</th><th>Desc.</th><th>Línea</th><th></th></tr></thead>
        <tbody>
          ${p.items
            .map(
              (it, idx) => `
            <tr>
              <td><input type="text" data-item="producto" data-id="${p.id}" data-idx="${idx}" value="${it.producto || ""}" /></td>
              <td><input type="number" data-item="cantidad" data-id="${p.id}" data-idx="${idx}" value="${it.cantidad || 0}" /></td>
              <td><input type="number" data-item="precio" data-id="${p.id}" data-idx="${idx}" value="${it.precio || 0}" /></td>
              <td><input type="number" data-item="descuento" data-id="${p.id}" data-idx="${idx}" value="${it.descuento || 0}" /></td>
              <td><input type="text" data-item="linea" data-id="${p.id}" data-idx="${idx}" value="${it.linea || ""}" /></td>
              <td><button class="btn-icono" data-accion="quitar-item" data-id="${p.id}" data-idx="${idx}">✕</button></td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>
      <div class="acciones-pendiente">
        <button class="btn btn-secundario" data-accion="agregar-item" data-id="${p.id}">+ Agregar producto</button>
        <button class="btn btn-primario" data-accion="confirmar" data-id="${p.id}">Confirmar y guardar</button>
        <button class="btn btn-secundario" data-accion="descartar" data-id="${p.id}">Descartar</button>
      </div>
    `;
    listaPendientes.appendChild(card);
  }
}

listaPendientes.addEventListener("input", (e) => {
  const id = e.target.dataset.id;
  const p = pendientes.find((x) => x.id === id);
  if (!p) return;
  if (e.target.dataset.campo) {
    p[e.target.dataset.campo] = e.target.value;
    if (e.target.dataset.campo === "vendedorCodigo" || e.target.dataset.campo === "vendedorNombre") {
      const card = e.target.closest(".tarjeta-pendiente");
      const resueltoEl = card ? card.querySelector(".resuelto") : null;
      if (resueltoEl) {
        resueltoEl.textContent = resolverVendedor(p.vendedorCodigo, p.vendedorNombre).nombre;
      }
    }
  } else if (e.target.dataset.item) {
    const idx = Number(e.target.dataset.idx);
    p.items[idx][e.target.dataset.item] = e.target.value;
  }
});

listaPendientes.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-accion]");
  if (!btn) return;
  const id = btn.dataset.id;
  const accion = btn.dataset.accion;
  const p = pendientes.find((x) => x.id === id);

  if (accion === "descartar") {
    pendientes = pendientes.filter((x) => x.id !== id);
    renderPendientes();
  } else if (accion === "agregar-item") {
    p.items.push({ producto: "", cantidad: 1, precio: 0, descuento: 0, linea: "" });
    renderPendientes();
  } else if (accion === "quitar-item") {
    const idx = Number(btn.dataset.idx);
    p.items.splice(idx, 1);
    renderPendientes();
  } else if (accion === "confirmar") {
    confirmarPendiente(p);
  }
});

async function confirmarPendiente(p) {
  const filas = p.items
    .filter((it) => (it.producto || "").trim() !== "")
    .map((it) => ({
      fecha: p.fecha,
      vendedorCodigo: p.vendedorCodigo,
      vendedorNombre: p.vendedorNombre,
      producto: it.producto,
      cantidad: it.cantidad,
      precio: it.precio,
      descuento: it.descuento,
      linea: it.linea,
      factura: p.fileName,
    }));
  if (!filas.length) return;
  await fetch("/api/registros", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filas }),
  });
  pendientes = pendientes.filter((x) => x.id !== p.id);
  renderPendientes();
  await cargarTodo();
}

function renderRecientes() {
  const tbody = document.querySelector("#tabla-recientes tbody");
  const ultimos = [...registros].slice(-10).reverse();
  tbody.innerHTML = ultimos
    .map((r) => {
      const subtotal = (Number(r.cantidad) || 0) * (Number(r.precio) || 0) - (Number(r.descuento) || 0);
      return `<tr><td>${r.fecha || ""}</td><td>${r.vendedorNombre || ""}</td><td>${r.producto || ""}</td><td style="text-align:right">${money(subtotal)}</td></tr>`;
    })
    .join("");
}

// ---------------------------------------------------------------------------
// Panel (ranking + objetivos)
// ---------------------------------------------------------------------------
function renderPanel() {
  const resumen = calcularResumen();
  const tarjetas = document.getElementById("tarjetas-resumen");
  const totalGeneral = resumen.reduce((s, v) => s + v.total, 0);
  const facturasTotales = new Set(registros.map((r) => r.factura)).size;

  if (resumen.length === 0) {
    tarjetas.innerHTML = "";
  } else {
    tarjetas.innerHTML = `
      <div class="tarjeta-mini"><div class="etiqueta">💰 Total vendido</div><div class="valor">${money(totalGeneral)}</div></div>
      <div class="tarjeta-mini"><div class="etiqueta">🧾 Facturas</div><div class="valor">${facturasTotales}</div></div>
      <div class="tarjeta-mini"><div class="etiqueta">👥 Vendedores</div><div class="valor">${resumen.length}</div></div>
      <div class="tarjeta-mini"><div class="etiqueta">🏆 Líder</div><div class="valor" style="font-size:14px">${resumen[0].nombre}</div></div>
    `;
  }

  const lista = document.getElementById("ranking-lista");
  if (resumen.length === 0) {
    lista.innerHTML = `<p style="color:#A8A29E;font-size:13px;">Todavía no hay ventas cargadas.</p>`;
    return;
  }

  lista.innerHTML = resumen
    .map((v, idx) => {
      const rank = idx + 1;
      const medalla = rank === 1 ? "🥇" : rank === 2 ? "🥈" : rank === 3 ? "🥉" : rank;
      const objetivo = objetivoDe(v.vendedorKey);
      const scaleMax = objetivo ? Math.max(objetivo * 1.2, v.total) : Math.max(v.total, 1);
      const fillPct = Math.min((v.total / scaleMax) * 100, 100);
      const markerPct = objetivo ? Math.min((objetivo / scaleMax) * 100, 100) : null;
      const pctObjetivo = objetivo ? (v.total / objetivo) * 100 : null;
      const cumplido = objetivo && v.total >= objetivo;
      let color = "#0F766E";
      if (objetivo) {
        if (pctObjetivo >= 100) color = "#059669";
        else if (pctObjetivo >= 70) color = "#D97706";
        else color = "#E11D48";
      }
      return `
      <div class="fila-ranking">
        <div class="ranking-top">
          <div class="ranking-nombre"><span class="medalla">${medalla}</span> ${v.nombre}</div>
          <div class="ranking-total">${money(v.total)}</div>
        </div>
        <div class="barra-objetivo-fondo">
          <div class="barra-objetivo-relleno" style="width:${fillPct}%;background:${color};"></div>
          ${markerPct !== null ? `<div class="marcador-objetivo" style="left:${markerPct}%;"></div>` : ""}
        </div>
        ${
          objetivo
            ? `<div class="texto-objetivo ${cumplido ? "cumplido" : "pendiente"}">${
                cumplido ? "🏆 Objetivo cumplido" : `Faltan ${money(objetivo - v.total)} (${pctObjetivo.toFixed(0)}%)`
              }</div>`
            : ""
        }
        <div class="ranking-meta">
          <span>${v.items} unidades</span>
          <span>${v.facturas} facturas</span>
          <span id="objetivo-wrap-${v.vendedorKey}">
            <button class="link-objetivo" data-accion="editar-objetivo" data-key="${v.vendedorKey}">
              🎯 ${objetivo ? "Editar objetivo" : "Poner objetivo"}
            </button>
          </span>
        </div>
      </div>`;
    })
    .join("");
}

document.getElementById("ranking-lista").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-accion='editar-objetivo']");
  if (!btn) return;
  const key = btn.dataset.key;
  const wrap = document.getElementById(`objetivo-wrap-${CSS.escape(key)}`);
  const actual = objetivoDe(key);
  wrap.innerHTML = `
    <span class="form-objetivo-inline">
      <input type="number" value="${actual || ""}" placeholder="Monto objetivo" id="input-objetivo-temp" />
      <button class="btn-icono" data-accion="guardar-objetivo" data-key="${key}">✓</button>
      <button class="btn-icono" data-accion="cancelar-objetivo" data-key="${key}">✕</button>
    </span>
  `;
  document.getElementById("input-objetivo-temp").focus();
});

document.getElementById("ranking-lista").addEventListener("click", async (e) => {
  const btnG = e.target.closest("button[data-accion='guardar-objetivo']");
  const btnC = e.target.closest("button[data-accion='cancelar-objetivo']");
  if (btnC) {
    renderPanel();
    return;
  }
  if (btnG) {
    const key = btnG.dataset.key;
    const valor = Number(document.getElementById("input-objetivo-temp").value) || 0;
    const v = vendedores.find((x) => String(x.id) === String(key));
    await fetch("/api/vendedores", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: key, nombre: v ? v.nombre : key, objetivo: valor }),
    });
    await cargarTodo();
  }
});

// ---------------------------------------------------------------------------
// Vendedores
// ---------------------------------------------------------------------------
function renderVendedores() {
  const tbody = document.querySelector("#tabla-vendedores tbody");
  tbody.innerHTML = vendedores
    .map(
      (v) => `
    <tr>
      <td>${v.id}</td>
      <td>${v.nombre}</td>
      <td>${v.objetivo ? money(v.objetivo) : "-"}</td>
      <td><button class="btn-icono" data-accion="eliminar-vendedor" data-id="${v.id}">🗑</button></td>
    </tr>`
    )
    .join("");
}

document.querySelector("#tabla-vendedores").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-accion='eliminar-vendedor']");
  if (!btn) return;
  await fetch(`/api/vendedores/${encodeURIComponent(btn.dataset.id)}`, { method: "DELETE" });
  await cargarTodo();
});

document.getElementById("btn-agregar-vendedor").addEventListener("click", async () => {
  const codigo = document.getElementById("v-codigo").value.trim();
  const nombre = document.getElementById("v-nombre").value.trim();
  const objetivo = Number(document.getElementById("v-objetivo").value) || 0;
  if (!codigo || !nombre) {
    alert("Completá código/alias y nombre");
    return;
  }
  await fetch("/api/vendedores", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: codigo, nombre, objetivo }),
  });
  document.getElementById("v-codigo").value = "";
  document.getElementById("v-nombre").value = "";
  document.getElementById("v-objetivo").value = "";
  await cargarTodo();
});

// ---------------------------------------------------------------------------
// Exportar
// ---------------------------------------------------------------------------
document.getElementById("btn-exportar").addEventListener("click", () => {
  window.location.href = "/api/exportar";
});

// ---------------------------------------------------------------------------
cargarTodo();
