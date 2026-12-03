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

## Licença do modelo

A segmentação usa `@imgly/background-removal-node` (modelos ISNet embutidos), licenciado sob **AGPL-3.0** — uso comercial em código fechado exige licença da IMG.LY.
