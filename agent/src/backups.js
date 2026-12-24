// Piphin Agent · backups: um .tar.gz da pasta do servidor em servers/<id>/backups
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const KEEP_AUTO = 7; // backups automáticos (agendados) guardados por servidor
// no Windows (só nos testes) usa o tar do próprio Windows: o do Git acha que "C:" é um computador remoto
const TAR = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
const tar = (args, cwd) => new Promise((resolve, reject) => execFile(TAR, args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 6 * 3600 * 1000 },
  (err, out, errOut) => (err && !onlyChanged(args, err, errOut) ? reject(new Error("tar: " + String(errOut || err.message).trim().slice(0, 300))) : resolve(out))));

// com o servidor ligado, o tar sai com código 1 quando um arquivo (o log, o mapa) muda durante a leitura: o backup está inteiro
const onlyChanged = (args, err, text) => args[0] === "-czf" && err.code === 1
  && String(text).trim().split("\n").every((l) => /file changed as we read it|removed before we read it|socket ignored/i.test(l));

class Backups {
  constructor(servers) { this.servers = servers; this.running = new Set(); }
  dir(id) { return path.join(this.servers.dir(id), "backups"); }
  index(id) { try { return JSON.parse(fs.readFileSync(path.join(this.dir(id), "index.json"), "utf8")); } catch { return []; } }
  saveIndex(id, list) { 
    const f = path.join(this.dir(id), "index.json");
    fs.mkdirSync(this.dir(id), { recursive: true }); fs.writeFileSync(f + ".tmp", JSON.stringify(list, null, 1)); fs.renameSync(f + ".tmp", f);
  }
  list(id) { this.servers.get(id); return this.index(id).filter((b) => fs.existsSync(path.join(this.dir(id), b.file))); }

  async create(id, { note = "", auto = false } = {}) {
    this.servers.get(id);
    if (this.running.has(id)) throw new Error("Já tem um backup deste servidor em andamento");
    this.running.add(id);
    try {
      const bid = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14) + "-" + crypto.randomBytes(2).toString("hex");
      const file = `${bid}.tar.gz`, out = path.join(this.dir(id), file);
      fs.mkdirSync(this.dir(id), { recursive: true });
      this.servers.system(id, auto ? "Backup automático começou..." : "Backup começou...");
      const t0 = Date.now();
      try { await tar(["-czf", out, "-C", this.servers.dataDir(id), "."]); }
      catch (e) { fs.rmSync(out, { force: true }); throw e; } // o pedaço que sobrou só ocuparia o disco
      const size = fs.statSync(out).size;
      const item = { id: bid, file, size, at: Date.now(), note: String(note).slice(0, 100), auto, seconds: Math.round((Date.now() - t0) / 1000) };
      let list = [item, ...this.index(id)];
      // os automáticos mais antigos saem; os feitos à mão ficam
      const autos = list.filter((b) => b.auto);
      for (const old of autos.slice(KEEP_AUTO)) { fs.rmSync(path.join(this.dir(id), old.file), { force: true }); list = list.filter((b) => b !== old); }
      this.saveIndex(id, list);
      this.servers.system(id, `Backup pronto (${(size / 1048576).toFixed(1)} MB).`);
      return item;
    } catch (e) {
      this.servers.system(id, `O backup falhou: ${e.message}`);
      throw e;
    } finally { this.running.delete(id); }
  }
  // restaurar: o servidor precisa estar desligado; a pasta atual é trocada pelo conteúdo do backup
  async restore(id, bid) {
    const s = this.servers.get(id), b = this.index(id).find((x) => x.id === bid);
    if (!b) throw Object.assign(new Error("Backup não encontrado"), { status: 404 });
    if (s.installState === "installing") throw new Error("Aguarde a instalação terminar");
    if (this.running.has(id)) throw new Error("Já tem um backup deste servidor em andamento");
    this.running.add(id);
    try { return await this.swap(id, b); } finally { this.running.delete(id); }
  }
  async swap(id, b) {
    const state = this.servers.r(id).state;
    if (state !== "offline") await this.servers.power(id, "stop");
    const data = this.servers.dataDir(id), tmp = data + ".restaurando", old = data + ".anterior";
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
    this.servers.system(id, "Restaurando o backup...");
    try { await tar(["-xzf", path.join(this.dir(id), b.file), "-C", tmp]); }
    catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    // a pasta atual só é apagada depois que a restaurada está no lugar
    fs.rmSync(old, { recursive: true, force: true });
    fs.renameSync(data, old);
    try { fs.renameSync(tmp, data); } catch (e) { fs.renameSync(old, data); throw e; }
    fs.rmSync(old, { recursive: true, force: true });
    this.servers.system(id, "Backup restaurado.");
    return true;
  }
  remove(id, bid) {
    const list = this.index(id), b = list.find((x) => x.id === bid);
    if (!b) throw Object.assign(new Error("Backup não encontrado"), { status: 404 });
    fs.rmSync(path.join(this.dir(id), b.file), { force: true });
    this.saveIndex(id, list.filter((x) => x !== b));
    return true;
  }
  file(id, bid) {
    const b = this.index(id).find((x) => x.id === bid);
    if (!b) throw Object.assign(new Error("Backup não encontrado"), { status: 404 });
    const f = path.join(this.dir(id), b.file);
    return { size: fs.statSync(f).size, name: `${id}-${b.file}`, stream: fs.createReadStream(f) };
  }
}
module.exports = Backups;
