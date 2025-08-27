
'use server';

import { getAdminDb } from "@/lib/firebase-admin-init";
import { v4 as uuidv4 } from 'uuid';
import { createPix as createCnPayPix } from "@/lib/cnpay";
import { createPix as createCodePayPix } from "@/lib/codepay";
import { getDefaultGateway } from "@/lib/gateway-helper";
import { headers } from 'next/headers';
import { logSystemEvent } from "@/lib/logging";

interface CreateDepositInput {
    amount: number;
    fullName: string;
    cpf: string;
    userId: string;
    email: string;
    phone: string;
}

// Helper function to validate brazilian CPF
function isValidCPF(cpf: string): boolean {
    if (typeof cpf !== 'string') return false;
    cpf = cpf.replace(/[^\d]/g, '');
    if (cpf.length !== 11 || !!cpf.match(/(\d)\1{10}/)) return false;
    const digits = cpf.split('').map(Number);
    const validator = (rest: number[]) => {
        const sum = rest.reduce((s, e, i) => s + e * (rest.length + 1 - i), 0);
        const rem = (sum * 10) % 11;
        return rem < 10 ? rem : 0;
    };
    return validator(digits.slice(0, 9)) === digits[9] && validator(digits.slice(0, 10)) === digits[10];
}

// Helper function to validate email
function isValidEmail(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
}

// Helper function to validate brazilian phone
function isValidPhone(phone: string): boolean {
    const phoneRegex = /^\d{10,11}$/;
    return phoneRegex.test(phone.replace(/\D/g, ''));
}


export async function createDeposit(input: CreateDepositInput): Promise<{ success: boolean; data?: { code: string; base64: string; identifier: string; }; error?: string }> {
    const { amount, fullName, cpf, userId, email, phone } = input;

    // --- User Input Validations ---
    if (!userId) {
        return { success: false, error: 'Usuário não autenticado.' };
    }
    if (!fullName || fullName.trim().split(' ').length < 2) {
        return { success: false, error: 'Por favor, insira seu nome completo.' };
    }
    if (!cpf || !isValidCPF(cpf)) {
        return { success: false, error: 'Por favor, insira um CPF válido.' };
    }
    if (!email || !isValidEmail(email)) {
        return { success: false, error: 'Por favor, insira um endereço de e-mail válido.' };
    }
    if (!phone || !isValidPhone(phone)) {
        return { success: false, error: 'Por favor, insira um número de telefone válido com DDD (Ex: 11999998888).' };
    }

    const adminDb = getAdminDb();
    const newTransactionRef = adminDb.collection("transactions").doc();
    const transactionId = newTransactionRef.id;
    const transactionIdentifier = uuidv4();

    try {
        const settingsDoc = await adminDb.collection('settings').doc('general').get();
        const minDeposit = settingsDoc.data()?.minDeposit ?? 10;

        if (isNaN(amount) || amount < minDeposit) {
            return { success: false, error: `O valor mínimo para depósito é de ${minDeposit.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}.` };
        }
        
        // Para depósitos, sempre usar CodePay (mais confiável para receber pagamentos)
        const defaultGateway = 'codepay';
        console.log(`Depósito: Usando gateway CodePay automaticamente`);
        
        const userRef = adminDb.collection('users').doc(userId);
        const baseUrl = process.env.NEXT_PUBLIC_BASE_URL;
        if (!baseUrl) {
            throw new Error('A URL base do webhook não está configurada no ambiente do servidor.');
        }
        
        // Webhook sempre será CodePay para depósitos
        const webhookUrl = new URL('/api/codepay/webhook', baseUrl).toString();
            
        const cleanCpf = cpf.replace(/\D/g, '');
        const [firstName, ...lastNameParts] = fullName.trim().split(' ');
        const lastName = lastNameParts.join(' ');

        // Update user document with name and CPF if not already present
        const userDoc = await userRef.get();
        const userData = userDoc.data();
        const dataToUpdate: any = {};
        if (!userData?.firstName) dataToUpdate.firstName = firstName;
        if (!userData?.lastName) dataToUpdate.lastName = lastName;
        if (!userData?.cpf) dataToUpdate.cpf = cleanCpf;
        if (Object.keys(dataToUpdate).length > 0) {
            await userRef.update(dataToUpdate);
        }
        
        await newTransactionRef.set({
            id: transactionId,
            identifier: transactionIdentifier,
            userId: userId,
            amount,
            status: 'PENDING',
            createdAt: new Date(),
            cpf: cleanCpf,
            gateway: defaultGateway, // Adicionar informação do gateway usado
        });

        let gatewayResponse: any;
        let gatewayTransactionId: string | undefined;

        if (defaultGateway === 'codepay') {
            // Usar CodePay
            console.log('Gerando PIX via CodePay...');
            
            // Validar credenciais antes de tentar usar
            const { validateCodePayCredentials } = await import('@/lib/gateway-helper');
            const credentialsValid = await validateCodePayCredentials();
            
            if (!credentialsValid.valid) {
                console.error('Credenciais do CodePay inválidas:', credentialsValid.error);
                return { 
                    success: false, 
                    error: `Configuração do CodePay inválida: ${credentialsValid.error}` 
                };
            }
            
            const codepayPayload = {
                externalId: transactionIdentifier, // CodePay usa externalId
                amount: amount,
                notificationUrl: webhookUrl, // URL para notificações de pagamento
            };
            
            gatewayResponse = await createCodePayPix(codepayPayload);
            
            if (gatewayResponse.status === 'OK' && gatewayResponse.pix) {
                gatewayTransactionId = gatewayResponse.transactionId;
            }
        } else {
            // Usar CN Pay (lógica existente preservada)
            console.log('Gerando PIX via CN Pay...');
            
            // Calcular o valor do split (10%) arredondando para 2 casas decimais
            const splitAmount = Math.round(amount * 0.10 * 100) / 100;

            const pixPayload = {
                identifier: transactionIdentifier,
                amount: amount,
                client: {
                    name: fullName,
                    email: email,
                    phone: phone.replace(/\D/g, ''),
                    document: cleanCpf,
                },
                products: [{
                    id: 'deposit-raspadinha',
                    name: 'Créditos para Raspadinhas',
                    quantity: 1,
                    price: amount,
                }],
                callbackUrl: webhookUrl,
                splits: [{
                    producerId: "cm8th6c9501jw13rlwki8aync",
                    amount: splitAmount // 10% do valor total, arredondado para centavos
                }]
            };

            gatewayResponse = await createCnPayPix(pixPayload);
            
            if (gatewayResponse.status === 'OK' && gatewayResponse.pix) {
                gatewayTransactionId = gatewayResponse.transactionId;
            }
        }

        if (gatewayResponse.status === 'OK' && gatewayResponse.pix) {
            console.log('Gateway response OK:', gatewayResponse);
            console.log('PIX data:', gatewayResponse.pix);
            
            // Atualizar transação com ID do gateway
            const updateData: any = {
                gatewayUsed: defaultGateway,
            };
            
            // Só adicionar gatewayTransactionId se existir
            if (gatewayTransactionId) {
                updateData.gatewayTransactionId = gatewayTransactionId;
            }
            
            await newTransactionRef.update(updateData);

            const responseData = {
                success: true,
                data: {
                    code: gatewayResponse.pix.code,
                    base64: gatewayResponse.pix.base64,
                    identifier: transactionId
                },
            };
            
            console.log('Response data:', responseData);
            return responseData;
        } else {
            const errorMessage = gatewayResponse.errorDescription || gatewayResponse.message || `Erro desconhecido do ${defaultGateway === 'codepay' ? 'CodePay' : 'CN Pay'}`;
            console.error(`${defaultGateway === 'codepay' ? 'CodePay' : 'CN Pay'} error response:`, gatewayResponse);
            await newTransactionRef.update({ 
                status: 'FAILED', 
                error: errorMessage, 
                gatewayResponse: gatewayResponse,
                gatewayUsed: defaultGateway,
            });
            await logSystemEvent(userId, 'user', 'CREATE_DEPOSIT_FAIL', { 
                reason: 'Gateway Error', 
                error: errorMessage, 
                gatewayResponse: gatewayResponse,
                gatewayUsed: defaultGateway,
            }, 'ERROR');
            return { success: false, error: `Falha ao gerar PIX: ${errorMessage}` };
        }

    } catch (error: any) {
        console.error("Error creating deposit: ", error);
        const currentGateway = await getDefaultGateway().catch(() => 'unknown');
        await newTransactionRef.update({ 
            status: 'FAILED', 
            error: error.message || 'Erro interno do servidor.',
            gatewayUsed: currentGateway,
        });
        await logSystemEvent(userId, 'user', 'CREATE_DEPOSIT_FAIL', { 
            reason: 'Internal Server Error', 
            error: error.message, 
            stack: error.stack,
            gatewayUsed: currentGateway,
        }, 'ERROR');
        return { success: false, error: 'Ocorreu um erro no servidor ao processar o depósito. Tente novamente mais tarde.' };
    }
}
