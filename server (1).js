// Servidor de Sombras de Ventara: entrega o jogo e sincroniza as salas.
const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 20000 });

app.use(express.static(path.join(__dirname, "public")));
// se o index.html foi enviado solto, sem a pasta public, ele também funciona
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/saude", (req, res) => res.send("ok"));

const MAX_JOGADORES = 8;
const LETRAS = "ABCDEFGHJKMNPQRSTUVWXYZ"; // sem I, L e O, que confundem
const salas = new Map(); // código -> { inicio, jogadores: Map(id -> jogador) }

// Dano igual para todos no duelo: [dano, alcance, intervalo mínimo em ms]
const GOLPES = {
  golpe: [8, 8, 220], forte: [14, 9, 450], shur: [6, 70, 500], jutsu: [18, 70, 1200],
  linhagem: [26, 45, 5000], colosso: [20, 40, 700], ilusao: [6, 16, 5000],
};
const EFEITOS = ["jutsu", "shur", "linhagem", "ilusao", "esquiva", "golpe"];

const num = (v, min, max) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : 0);
const texto = (v, n) => String(v == null ? "" : v).replace(/[<>&"'`]/g, "").trim().slice(0, n);

function novoCodigo() {
  let c;
  do { c = Array.from({ length: 4 }, () => LETRAS[Math.floor(Math.random() * LETRAS.length)]).join(""); }
  while (salas.has(c));
  return c;
}

function limpaEstado(e) {
  e = e || {};
  return {
    x: num(e.x, -3300, 3300), y: num(e.y, -10, 300), z: num(e.z, -3300, 3300), yaw: num(e.yaw, -100, 100),
    sp: num(e.sp, 0, 120), atk: num(e.atk, 0, 2), block: e.block ? 1 : 0, dodge: num(e.dodge, 0, 1),
    noAr: e.noAr ? 1 : 0, vy: num(e.vy, -40, 40), giro: num(e.giro, 0, 1), mode: num(e.mode, 0, 30), colo: num(e.colo, 0, 20),
    golpe: e.golpe && typeof e.golpe.k === "string" ? { k: texto(e.golpe.k, 16), t: num(e.golpe.t, -1, 2), n: num(e.golpe.n, 0, 1e6) } : null,
    p: num(e.p, 0, 29) | 0, lv: num(e.lv, 1, 3000) | 0, arma: texto(e.arma, 30), tai: e.tai == null ? null : num(e.tai, 0, 5) | 0,
    usaTai: !!e.usaTai, bl: e.bl ? texto(e.bl, 30) : null, el: e.el ? texto(e.el, 12) : null, pronto: !!e.pronto,
  };
}

function entra(socket, codigo, nome) {
  sai(socket);
  const sala = salas.get(codigo);
  sala.jogadores.set(socket.id, {
    id: socket.id, nome: texto(nome, 14) || "Ninja", hp: 100, pontos: 0, protegido: Date.now() + 3000,
    ultimoDano: 0, golpes: {}, estado: limpaEstado(),
  });
  socket.data.sala = codigo;
  socket.join(codigo);
}

function sai(socket) {
  const codigo = socket.data.sala;
  const sala = codigo && salas.get(codigo);
  if (!sala) return;
  const j = sala.jogadores.get(socket.id);
  sala.jogadores.delete(socket.id);
  socket.leave(codigo);
  socket.data.sala = null;
  if (j) io.to(codigo).emit("saiu", { id: j.id, nome: j.nome });
  // sala vazia é guardada por 10 minutos, para quem caiu poder voltar
  if (!sala.jogadores.size) sala.vaziaDesde = Date.now();
}

io.on("connection", (socket) => {
  const responde = (cb, dados) => typeof cb === "function" && cb(dados);

  socket.on("criar", (d, cb) => {
    if (salas.size > 500) return responde(cb, { ok: false, erro: "Servidor cheio. Tente mais tarde." });
    const codigo = novoCodigo();
    salas.set(codigo, { inicio: Date.now(), jogadores: new Map() });
    entra(socket, codigo, d && d.nome);
    responde(cb, { ok: true, codigo });
  });

  socket.on("entrar", (d, cb) => {
    const codigo = texto(d && d.codigo, 4).toUpperCase();
    // "recriar": o servidor reiniciou e o jogador quer voltar para a mesma sala
    if (!salas.has(codigo) && d && d.recriar && /^[A-Z]{4}$/.test(codigo))
      salas.set(codigo, { inicio: Date.now(), jogadores: new Map() });
    const sala = salas.get(codigo);
    if (!sala) return responde(cb, { ok: false, erro: "Sala não encontrada. Confira o código." });
    if (sala.jogadores.size >= MAX_JOGADORES) return responde(cb, { ok: false, erro: "A sala está cheia (8 jogadores)." });
    entra(socket, codigo, d.nome);
    socket.to(codigo).emit("entrou", { nome: sala.jogadores.get(socket.id).nome });
    responde(cb, { ok: true, codigo });
  });

  const atual = () => {
    const sala = salas.get(socket.data.sala);
    return sala && { sala, eu: sala.jogadores.get(socket.id), codigo: socket.data.sala };
  };

  socket.on("estado", (e) => {
    const c = atual();
    if (c) c.eu.estado = limpaEstado(e);
  });

  socket.on("efeito", (e) => {
    const c = atual();
    if (!c || !e || !EFEITOS.includes(e.tipo)) return;
    socket.to(c.codigo).emit("efeito", { id: socket.id, tipo: e.tipo, el: texto(e.el, 12) });
  });

  // o cliente avisa que acertou; o servidor confere e decide o dano e os pontos
  socket.on("golpe", (d) => {
    const c = atual();
    if (!c || !d || !Object.prototype.hasOwnProperty.call(GOLPES, d.tipo)) return;
    const { sala, eu, codigo } = c;
    const alvo = sala.jogadores.get(d.alvo);
    if (!alvo || alvo === eu || !eu.estado.pronto || !alvo.estado.pronto) return;
    const [dano, alcance, intervalo] = GOLPES[d.tipo];
    const agora = Date.now();
    const chave = d.tipo + ":" + alvo.id;
    if (agora - (eu.golpes[chave] || 0) < intervalo) return;
    if (Math.hypot(eu.estado.x - alvo.estado.x, eu.estado.z - alvo.estado.z) > alcance) return;
    if (agora < alvo.protegido || alvo.estado.dodge > 0) return;
    eu.golpes[chave] = agora;
    const valor = alvo.estado.block ? Math.ceil(dano / 4) : dano;
    alvo.hp -= valor;
    alvo.ultimoDano = agora;
    eu.protegido = 0; // quem ataca perde a proteção de início
    io.to(codigo).emit("dano", { alvo: alvo.id, de: eu.id, valor, hp: Math.max(0, alvo.hp) });
    if (alvo.hp <= 0) {
      eu.pontos++;
      alvo.hp = 100;
      alvo.protegido = agora + 4000;
      io.to(codigo).emit("nocaute", { alvo: alvo.id, de: eu.id, nomeAlvo: alvo.nome, nomeDe: eu.nome });
    }
  });

  socket.on("disconnect", () => sai(socket));
});

// 15 vezes por segundo cada sala recebe o retrato de todos
setInterval(() => {
  const agora = Date.now();
  for (const [codigo, sala] of salas) {
    if (!sala.jogadores.size) {
      if (agora - sala.vaziaDesde > 600000) salas.delete(codigo);
      continue;
    }
    const jogadores = [];
    for (const j of sala.jogadores.values()) {
      if (j.hp < 100 && agora - j.ultimoDano > 6000) j.hp = Math.min(100, j.hp + 1);
      jogadores.push({ id: j.id, nome: j.nome, hp: j.hp, pontos: j.pontos, e: j.estado });
    }
    io.to(codigo).volatile.emit("mundo", { tempo: agora - sala.inicio, jogadores });
  }
}, 66);

const PORTA = process.env.PORT || 3000;
server.listen(PORTA, "0.0.0.0", () => console.log("Sombras de Ventara no ar na porta " + PORTA));
