import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { GoogleGenerativeAI } from '@google/generative-ai';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

// Memória de curto prazo para leads que ainda não estão salvos no CRM
const memoriaTemporaria = new Map();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// --- 🕵️ RAIO-X DO BANCO: O que o Supabase realmente salvou? ---
supabase.from('leads_mg').select('cnpj, razao_social').limit(2).then(({ data, error }) => {
  console.log("\n=========================================");
  console.log("🕵️ RAIO-X: COMO O CNPJ ESTÁ SALVO LÁ NO BANCO?");
  if (error) console.log("Erro ao acessar leads_mg:", error.message);
  else console.log(data);
  console.log("=========================================\n");
});
// ---------------------------------------------------------------

// ROTA 1: BUSCAR E CRUZAR LEADS (REDE DE CAPTURA EM 3 PASSOS)
app.get('/api/leads', async (req, res) => {
  try {
    const { data: orcamentos, error } = await supabase
      .from('orcamentos')
      .select('*')
      .order('criado_em', { ascending: false })
      .limit(30);

    if (error) throw error;

    console.log(`\n--- BUSCANDO ${orcamentos.length} ORÇAMENTOS ---`);

    const formattedLeads = await Promise.all(orcamentos.map(async (orc) => {
      const cnpjLimpo = orc.cliente_cpf_cnpj ? String(orc.cliente_cpf_cnpj).replace(/\D/g, '') : '';
      let enriched = { capital: 'N/A', fundacao: 'N/A', perfil_ia: 'Novo lead. Perfil ainda não mapeado.' };

      if (cnpjLimpo) {
        let cnpjSemZero = cnpjLimpo;
        while(cnpjSemZero.startsWith('0')) {
            cnpjSemZero = cnpjSemZero.substring(1);
        }

        console.log(`[🔍 Buscando] Empresa: ${orc.cliente_empresa}`);

        // TENTATIVA 1: CNPJ exato (Como string)
        let { data: leadMg } = await supabase
          .from('leads_mg')
          .select('capital_social, data_inicio_atividade, perfil_ia')
          .eq('cnpj', cnpjLimpo)
          .maybeSingle();

        // TENTATIVA 2: CNPJ sem zero (Caso o Supabase tenha cortado)
        if (!leadMg) {
          const { data: leadMg2 } = await supabase
            .from('leads_mg')
            .select('capital_social, data_inicio_atividade, perfil_ia')
            .eq('cnpj', cnpjSemZero)
            .maybeSingle();
          leadMg = leadMg2;
        }

        // TENTATIVA 3: Busca tolerante (LIKE) caso tenha espaços invisíveis no banco
        if (!leadMg) {
          const { data: leadMg3 } = await supabase
            .from('leads_mg')
            .select('capital_social, data_inicio_atividade, perfil_ia')
            .like('cnpj', `%${cnpjSemZero}%`)
            .maybeSingle();
          leadMg = leadMg3;
        }

        if (leadMg) {
          console.log(`✅ [ACHEI!] ${orc.cliente_empresa} - Capital: ${leadMg.capital_social}`);
          
          enriched.capital = leadMg.capital_social ? `R$ ${Number(leadMg.capital_social).toLocaleString('pt-BR')}` : 'N/A';

          let dataFormatada = leadMg.data_inicio_atividade;
          if (dataFormatada && typeof dataFormatada === 'string' && dataFormatada.includes('-')) {
              const partes = dataFormatada.split('-');
              if(partes.length === 3) dataFormatada = `${partes[2]}/${partes[1]}/${partes[0]}`;
          }
          enriched.fundacao = dataFormatada || 'N/A';
          if (leadMg.perfil_ia) enriched.perfil_ia = leadMg.perfil_ia;
        } else {
          console.log(`❌ [FALHA] Não encontrado no banco: ${orc.cliente_empresa}`);
        }
      }

      const itensFormatados = typeof orc.itens === 'string' ? JSON.parse(orc.itens) : (orc.itens || []);

      return {
        id: orc.id.toString(),
        name: orc.cliente_nome || 'Cliente',
        initials: (orc.cliente_nome || 'CL').substring(0, 2).toUpperCase(),
        empresa: orc.cliente_empresa || 'Empresa',
        cpf_cnpj: orc.cliente_cpf_cnpj,
        telefone: orc.cliente_telefone,
        email: orc.cliente_email,
        endereco: orc.cliente_endereco || '',
        itens: itensFormatados,
        probabilidade: (orc.probabilidade_venda || 5),
        observacoes: orc.observacoes || '',
        vendedor: orc.vendedor_nome,
        status: orc.status || 'aguardando',
        atendido_por: orc.atendido_por || null,
        enriched: enriched,
        historico_compras: [],
        history: []
      };
    }));

    res.json(formattedLeads);
  } catch (error) {
    console.error('Erro ao buscar leads:', error);
    res.status(500).json({ error: 'Erro interno no servidor' });
  }
});

// =======================================================================
// 🛒 ROTAS DO CATÁLOGO DE PRODUTOS (Para a Tela Admin)
// =======================================================================

// Buscar todos os produtos ativos
app.get('/api/produtos', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('produtos')
      .select('*')
      .eq('ativo', true)
      .order('categoria', { ascending: true });
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: 'Erro ao buscar produtos' });
  }
});

// Criar um novo produto
app.post('/api/produtos', async (req, res) => {
  try {
    const { categoria, titulo, specs, preco, desconto, prazo } = req.body;
    const { data, error } = await supabase
      .from('produtos')
      .insert([{ categoria, titulo, specs, preco, desconto, prazo }])
      .select();
      
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: 'Erro ao criar produto' });
  }
});

// Atualizar um produto existente (ou inativar)
app.put('/api/produtos/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const atualizacoes = req.body;
    const { data, error } = await supabase
      .from('produtos')
      .update(atualizacoes)
      .eq('id', id)
      .select();
      
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: 'Erro ao atualizar produto' });
  }
});


// =======================================================================
// 🤖 ROTA DO COPILOT: COM MEMÓRIA PERSISTENTE E RAG DINÂMICO
// =======================================================================
app.post('/api/copilot', async (req, res) => {
  try {
    const { lead, message, mode, vendedor } = req.body;
    const nomeContatoZap = lead.empresa;
    const vendedorCpf = vendedor?.cpf || '000.000.000-00';

    let orcamentoId = null;
    let dadosEnriquecidos = "";
    let catalogoDinamico = "CATÁLOGO INDISPONÍVEL NO MOMENTO.";

    // 1. BUSCA O ORÇAMENTO E OS DADOS DA LEADS_MG (Inteligência Real)
    if (nomeContatoZap && nomeContatoZap !== "Cliente Desconhecido") {
      const { data: orc } = await supabase
        .from('orcamentos')
        .select('id, cliente_cpf_cnpj')
        .or(`cliente_nome.ilike.%${nomeContatoZap}%,cliente_empresa.ilike.%${nomeContatoZap}%`)
        .maybeSingle();

      if (orc) {
        orcamentoId = orc.id;
        
        const cnpjLimpo = orc.cliente_cpf_cnpj ? String(orc.cliente_cpf_cnpj).replace(/\D/g, '') : '';
        if (cnpjLimpo) {
          const { data: mg } = await supabase
            .from('leads_mg')
            .select('*')
            .eq('cnpj', cnpjLimpo)
            .maybeSingle();
          
          if (mg) {
            dadosEnriquecidos = `
            DADOS REAIS DO BANCO (LEADS_MG) PARA ESSE CLIENTE:
            - Razão Social: ${mg.razao_social}
            - Capital Social: R$ ${mg.capital_social}
            - Data de Fundação: ${mg.data_inicio_atividade}
            - Localização: ${mg.logradouro}, ${mg.numero}, ${mg.bairro}, ${mg.municipio} - ${mg.uf}`;
          }
        }
      }
    }

    // 2. BUSCA O CATÁLOGO DE PREÇOS ATUALIZADO NO BANCO (RAG Dinâmico)
    // A IA só precisa saber dos preços se estiver no modo "vendedor" (Enciclopédia)
    if (mode === 'vendedor') {
      const { data: produtos } = await supabase
        .from('produtos')
        .select('*')
        .eq('ativo', true);

      if (produtos && produtos.length > 0) {
        catalogoDinamico = "TABELA DE PREÇOS E PRAZOS OFICIAIS DA GRÁFICA:\n";
        produtos.forEach(p => {
          const precoExibicao = p.desconto ? `R$ ${p.preco} (Promoção: R$ ${p.desconto})` : `R$ ${p.preco}`;
          catalogoDinamico += `- [${p.categoria}] ${p.titulo} (${p.specs || ''}): ${precoExibicao} - Prazo: ${p.prazo || 'Consultar'}\n`;
        });
      } else {
        catalogoDinamico = "O catálogo está vazio no momento. Avise o vendedor para cadastrar os produtos no sistema.";
      }
    }

    // 3. A VASSOURA MÁGICA (LIMPAR MEMÓRIA)
    if (mode === 'clear') {
      if (orcamentoId) {
        await supabase.from('copilot_historico').delete().eq('orcamento_id', orcamentoId).eq('vendedor_cpf', vendedorCpf);
      } else {
        memoriaTemporaria.delete(nomeContatoZap);
      }
      return res.json({ reply: "Memória apagada com sucesso!" });
    }

    // 4. INSTRUÇÕES DO SISTEMA (SEPARAÇÃO DE PODERES)
    let systemInstruction = "";
    
    // MODO SNIPER (Quebra de Objeção ⚡)
    if (mode === 'cliente') {
      systemInstruction = `Você é a PrintIA, especialista em fechamento B2B. Vendedor atual: ${vendedor?.name || 'Vendedor'}. Sua tarefa é agir rápido. O vendedor colará uma objeção do cliente. Gere argumentos curtos e persuasivos para quebrar a objeção. Não use tabela de preços a menos que o vendedor peça. DADOS DO CLIENTE: ${nomeContatoZap}. OBSERVAÇÕES: ${lead.observacoes || 'Nenhuma'}`;
    } 
    // MODO ENCICLOPÉDIA (Smart Chat 💬 e Sistema Principal)
    else {
      systemInstruction = `Você é a PrintIA, mentor estratégico e assistente de consultas. Vendedor atual: ${vendedor?.name || 'Vendedor'}. 
      Você tem acesso completo aos dados do cliente e ao catálogo de preços.
      
      DADOS DO CLIENTE ATUAL: ${nomeContatoZap}
      ${dadosEnriquecidos}
      
      ${catalogoDinamico}
      
      Seja prestativo. Se o vendedor perguntar sobre preços ou prazos, consulte a tabela acima com precisão. Se for para corrigir um texto, APENAS retorne o texto corrigido, sem aspas ou explicações.`;
    }

    // 5. RECUPERAR O HISTÓRICO
    let geminiHistory = [];
    if (orcamentoId) {
      const { data: hist } = await supabase
        .from('copilot_historico')
        .select('role, content')
        .eq('orcamento_id', orcamentoId)
        .eq('vendedor_cpf', vendedorCpf)
        .order('criado_em', { ascending: true })
        .limit(10);

      if (hist) {
        geminiHistory = hist.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
      }
    } else {
      geminiHistory = memoriaTemporaria.get(nomeContatoZap) || [];
    }

    // 6. ENVIAR PARA A INTELIGÊNCIA ARTIFICIAL
    const model = genAI.getGenerativeModel({
      model: 'gemini-1.5-flash',
      systemInstruction: systemInstruction
    });

    const chat = model.startChat({ history: geminiHistory });
    const result = await chat.sendMessage(message);
    const respostaIA = result.response.text();

    // 7. SALVAR A NOVA CONVERSA NO HISTÓRICO
    if (orcamentoId) {
      await supabase.from('copilot_historico').insert([
        { orcamento_id: orcamentoId, role: 'user', content: message, tab: mode, vendedor_cpf: vendedorCpf },
        { orcamento_id: orcamentoId, role: 'assistant', content: respostaIA, tab: mode, vendedor_cpf: vendedorCpf }
      ]);
    } else {
      const novoHistorico = [...geminiHistory, { role: 'user', parts: [{ text: message }] }, { role: 'model', parts: [{ text: respostaIA }] }];
      memoriaTemporaria.set(nomeContatoZap, novoHistorico);
    }

    res.json({ reply: respostaIA });

  } catch (error) {
    console.error('Erro Copilot:', error);
    res.status(500).json({ error: 'Erro interno ao processar a IA.' });
  }
});


const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Cérebro PrintIA rodando na porta ${PORT}`));