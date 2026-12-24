# Nexo Pay na Vercel (grátis, pelo celular)

Servidor do Pix Efí do VeroPonto. Sem PC: o certificado vai como variável.

## Variáveis (Vercel > projeto > Settings > Environment Variables)
- `EFI_CLIENT_ID`, `EFI_CLIENT_SECRET`, `EFI_PIX_KEY`, `EFI_CERT_P12_BASE64`
- `FIREBASE_API_KEY`, `WORKER_EMAIL`, `WORKER_PASSWORD` (mesmas do Worker Cloudflare)
- Opcional: `EFI_WEBHOOK_HMAC` (texto aleatório)

## Deploy pelo celular
1. Subir esta pasta num repositório GitHub (app/site do GitHub) **sem** segredos.
2. vercel.com > Add New > Project > importar o repositório > Deploy.
3. Colar as variáveis acima e fazer Redeploy.
4. Testar: abrir `https://SEU-PROJETO.vercel.app/api/efi-status?txid=teste`
   (erro da Efí = servidor no ar; falta só cobrança real).

## Rotas
- `POST /api/efi-pix {accountId,email,tier}` → QR/copia-e-cola
- `GET /api/efi-status?txid=` → status; pago libera Premium
- `POST /api/efi-webhook/pix` → aviso da Efí; reconsulta e libera Premium

Pix pessoa física: comprovante mostra nome do titular CPF (avisado no checkout).
