import { FieldValue, Timestamp, FieldPath } from "firebase-admin/firestore";
import { createTransfer } from "@/lib/cnpay";
import { createWithdrawal as createCodePayWithdrawal } from "@/lib/codepay";
import { normalizeString } from '@/lib/utils';
import axios from 'axios';

// ... existing code ...

export async function processWithdrawal(
    withdrawalId: string,
    action: 'approve' | 'reject'
): Promise<{ success: boolean; error?: string }> {
    const adminDb = getAdminDb();
    const withdrawalRef = adminDb.collection('withdrawals').doc(withdrawalId);
    
    try {
        if (action === 'reject') {
            return await adminDb.runTransaction(async (transaction) => {
                const withdrawalDoc = await transaction.get(withdrawalRef);
                if (!withdrawalDoc.exists || withdrawalDoc.data()?.status !== 'PENDING') {
                    throw new Error("Saque não encontrado ou já processado.");
                }
                const withdrawalData = withdrawalDoc.data()!;
                
                // Create ledger entry for the refund, which also updates the balance
                await createLedgerEntry(
                    transaction,
                    withdrawalData.userId,
                    'WITHDRAWAL_REFUND',
                    withdrawalData.amount,
                    `Saque rejeitado pelo admin.`,
                    withdrawalId
                );
                
                // Mark the withdrawal as REJECTED
                transaction.update(withdrawalRef, { status: 'REJECTED', updatedAt: FieldValue.serverTimestamp() });
                
                return { success: true };
            });
        }
        
        // --- Approval Logic ---
        const withdrawalDoc = await withdrawalRef.get();
        if (!withdrawalDoc.exists || withdrawalDoc.data()?.status !== 'PENDING') {
            throw new Error("Saque não encontrado ou já processado.");
        }
        const withdrawalData = withdrawalDoc.data()!;

        // Verificar qual gateway está configurado
        const settingsDoc = await adminDb.collection('settings').doc('gateway').get();
        if (!settingsDoc.exists) {
            throw new Error('Configuração do gateway não encontrada.');
        }
        
        const gatewaySettings = settingsDoc.data()!;
        const activeGateway = gatewaySettings.defaultGateway || 'cnpay';
        
        console.log(`Processando saque via gateway: ${activeGateway}`);
        
        let gatewayResponse: any;
        let gatewayUsed: string;
        let transferPayload: any;
        
        if (activeGateway === 'codepay') {
            // Processar via CodePay - sem callbackUrl (webhook configurado no painel)
            transferPayload = {
                identifier: withdrawalData.identifier,
                amount: withdrawalData.amount,
                pix: {
                    type: withdrawalData.pixKeyType,
                    key: withdrawalData.pixKey,
                }
            };

            console.log("Enviando saque para o CodePay com payload:", JSON.stringify(transferPayload, null, 2));
            gatewayResponse = await createCodePayWithdrawal(transferPayload);
            gatewayUsed = 'codepay';
            
        } else {
            // Processar via CNPay (gateway padrão)
            const baseUrl = process.env.NEXT_PUBLIC_BASE_URL;
            if (!baseUrl) {
                throw new Error('A URL base do webhook não está configurada no ambiente do servidor.');
            }
            const webhookUrl = new URL('/api/cnpay/withdrawal-webhook', baseUrl).toString();
            
            // REVERTED: Now we always get the server's IP for the gateway call, as this is more reliable in the admin context.
            const serverIp = await getPublicIPv4();
            
            transferPayload = {
                identifier: withdrawalData.identifier, 
                amount: withdrawalData.amount,
                discountFeeOfReceiver: false,
                pix: {
                    type: withdrawalData.pixKeyType,
                    key: withdrawalData.pixKey,
                },
                owner: {
                    name: withdrawalData.ownerData.name,
                    document: withdrawalData.ownerData.document,
                    ip: serverIp,
                },
                callbackUrl: webhookUrl,
            };

            console.log("Enviando saque para o CNPay com payload:", JSON.stringify(transferPayload, null, 2));
            gatewayResponse = await createTransfer(transferPayload);
            gatewayUsed = 'cnpay';
        }

        console.log(`Resposta recebida da ${gatewayUsed.toUpperCase()} para criação de saque:`, JSON.stringify(gatewayResponse, null, 2));

        if (gatewayResponse.status === 'OK' || gatewayResponse.withdraw) {
            const updatePayload: any = {
                status: 'APPROVED', // "Approved" means sent to gateway
                gatewayUsed: gatewayUsed,
                updatedAt: FieldValue.serverTimestamp(),
            };
            
            // Adicionar ID específico do gateway
            if (gatewayUsed === 'codepay') {
                updatePayload.codepayWithdrawalId = gatewayResponse.withdraw?.id;
            } else {
                updatePayload.cnpayWithdrawalId = gatewayResponse.withdraw?.id;
            }
            
            await withdrawalRef.update(updatePayload);
            return { success: true };
        } else {
            const errorMessage = gatewayResponse.errorDescription || gatewayResponse.message || `Erro desconhecido da ${gatewayUsed.toUpperCase()}`;
            console.error(`${gatewayUsed.toUpperCase()} error response:`, gatewayResponse);
            
            // Verificar se é erro 403 do CodePay (IP não autorizado)
            let userFriendlyError = errorMessage;
            let adminActionRequired = false;
            
            if (gatewayUsed === 'codepay' && gatewayResponse.errorDescription?.includes('403')) {
                userFriendlyError = `Erro de configuração do CodePay: IP do servidor não está na whitelist. 
                
Para resolver:
1. Acesse o painel do CodePay
2. Vá em Configurações → IPs Permitidos
3. Adicione o IP: 45.174.220.117
4. Aguarde 15-30 minutos para propagação

Erro técnico: ${errorMessage}`;
                adminActionRequired = true;
            } else if (gatewayUsed === 'codepay' && gatewayResponse.errorDescription?.includes('access denied for your ip address')) {
                userFriendlyError = `Erro de configuração do CodePay: IP do servidor não está autorizado.
                
Para resolver:
1. Acesse o painel do CodePay
2. Vá em Configurações → IPs Permitidos
3. Adicione o IP: 45.174.220.117
4. Aguarde 15-30 minutos para propagação

Erro técnico: ${errorMessage}`;
                adminActionRequired = true;
            }
            
            await adminDb.collection('webhook_errors').add({
                type: 'withdrawal_gateway_error',
                error: errorMessage,
                userFriendlyError: userFriendlyError,
                adminActionRequired: adminActionRequired,
                webhookData: { 
                    withdrawalId,
                    userId: withdrawalData.userId,
                    amount: withdrawalData.amount,
                    payloadSent: transferPayload,
                    gatewayResponse: gatewayResponse,
                    gatewayUsed: gatewayUsed
                },
                createdAt: FieldValue.serverTimestamp(),
                resolved: false,
            });

            await adminDb.runTransaction(async (transaction) => {
                await createLedgerEntry(
                    transaction,
                    withdrawalData.userId,
                    'WITHDRAWAL_REFUND',
                    withdrawalData.amount,
                    `Falha no gateway de pagamento.`,
                    withdrawalId
                );
                transaction.update(withdrawalRef, { status: 'FAILED', error: userFriendlyError, updatedAt: FieldValue.serverTimestamp() });
            });
            throw new Error(`Falha ao criar transferência: ${userFriendlyError}`);
        }

    } catch (error: any) {
        console.error(`Error processing withdrawal ${withdrawalId}:`, error);
        return { success: false, error: error.message || 'Falha ao processar o saque.' };
    }
}


