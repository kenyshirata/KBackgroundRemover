# KBackgroundRemover

App desktop (Electron) para remover fundo de imagens com IA **100% local** (sem internet) e editar a máscara manualmente.

## Executar

```
npm install
npm start
```

Gerar instalador Windows: `npm run dist` (saída em `dist/`).

## Sem perda de qualidade

- Os pixels originais nunca são reamostrados nem recomprimidos: a IA só gera a **máscara** (canal alfa).
- A imagem é reduzida com Lanczos para o modelo (1024²), e a máscara é ampliada com interpolação bicúbica + **filtro guiado colorido** na resolução original, para a borda seguir os contornos reais (cabelo, pelos).
- Exporta em PNG / WebP lossless / TIFF LZW (ou JPEG 100% 4:4:4 com fundo sólido), mantendo a resolução e o DPI.
- "Descontaminar cores" remove o halo do fundo antigo nas bordas semitransparentes.

## Ferramentas

| Tecla | Ação |
|---|---|
| B / L / W / H | Pincel · Laço · Varinha mágica · Mover |
| X (ou E / R) | Alternar Apagar / Restaurar · **Alt** inverte temporariamente |
| [ e ] · Shift+[ ] | Tamanho do pincel · Dureza |
| Shift+clique | Linha reta a partir do último traço |
| Espaço+arrastar, botão do meio/direito | Mover a visualização · Roda = zoom |
| 1 2 3 4 | Resultado · Sobreposição (vermelho = removido) · Máscara · Original |
| C (segurar) | Comparar com o original |
| 0 · Ctrl+1 | Ajustar à tela · 100% |
| Ctrl+Z / Ctrl+Y | Desfazer / Refazer |
| Ctrl+O · Ctrl+V · Ctrl+S · Ctrl+Shift+C | Abrir · Colar · Exportar · Copiar resultado |

Painel de ajustes: ponto preto/branco, contrair/expandir, suavizar borda (pré-visualização ao vivo, Enter aplica), refinar bordas, inverter, limpar ruído, voltar à máscara da IA.

## Download

Baixe a última versão em [Releases](https://github.com/kenyshirata/KBackgroundRemover/releases/latest):

- `KBackgroundRemover-Setup-x.y.z.exe` — instalador (recomendado, **atualiza sozinho**)
- `KBackgroundRemover-x.y.z-portable.exe` — portátil, sem instalar (avisa quando há versão nova)

## Atualizações

A versão instalada verifica o GitHub Releases ao abrir (e a cada 6 h), baixa a atualização em segundo plano e mostra
**"Reiniciar e atualizar"** no topo; se você só fechar o app, ela é instalada ao sair. Clique na versão no canto inferior
direito para verificar manualmente.

### Publicar uma nova versão

1. Aumente `version` no `package.json` (ex.: `1.0.1`) e faça o commit.
2. `npm run dist`
3. Crie a release com a tag `v<versão>` enviando os arquivos de `dist/`:

```
gh release create v1.0.1 --title "v1.0.1" --notes "..." "dist/KBackgroundRemover-Setup-1.0.1.exe" "dist/KBackgroundRemover-Setup-1.0.1.exe.blockmap" "dist/KBackgroundRemover-1.0.1-portable.exe" dist/latest.yml
```

O `latest.yml` é obrigatório: é ele que o app instalado lê para descobrir a nova versão.

## Licença

Copyright © 2026 Keny Shirata Jolondek

Este programa é software livre: você pode redistribuí-lo e/ou modificá-lo sob os termos da
**GNU Affero General Public License, versão 3** (AGPL-3.0-only), conforme publicada pela Free Software Foundation.

Este programa é distribuído na esperança de que seja útil, mas **SEM QUALQUER GARANTIA**; sem mesmo a garantia
implícita de COMERCIALIZAÇÃO ou ADEQUAÇÃO A UM PROPÓSITO ESPECÍFICO. Veja o arquivo [LICENSE](LICENSE) para detalhes.

### Componentes de terceiros

- [`@imgly/background-removal-node`](https://github.com/imgly/background-removal-js) (modelos ISNet embutidos) — AGPL-3.0, © IMG.LY GmbH
- [Electron](https://www.electronjs.org/) — MIT
- [sharp](https://sharp.pixelplumbing.com/) / libvips — Apache-2.0 / LGPL-3.0
- [ONNX Runtime](https://onnxruntime.ai/) — MIT
