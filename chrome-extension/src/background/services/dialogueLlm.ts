import { HumanMessage, SystemMessage, AIMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { createChatModel } from '../agent/helper';
import { createLogger } from '../log';
import { AgentNameEnum } from '@extension/storage';
import type { ProviderConfig, ModelConfig } from '@extension/storage';

const logger = createLogger('DialogueLlm');

export interface DialogueMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface DialogueResponse {
  reply: string;
  readyToExecute: boolean;
  refinedTask: string;
  userFormData?: Record<string, string>;
  fieldValue?: string;
}

export interface NarrationRequest {
  events: Array<{ state: string; details: string; actor: string; step: number }>;
  taskDescription: string;
  previousNarration?: string;
}

const DIALOGUE_SYSTEM_PROMPT = `Tu es un assistant vocal francais bienveillant. L'utilisateur est non-voyant et interagit uniquement par la voix.

REGLES ABSOLUES :
- Tu ne sais RIEN. Tu ne reponds JAMAIS aux questions toi-meme. Tu n'as AUCUNE connaissance.
- Ton SEUL role est de comprendre ce que l'utilisateur veut faire sur le web, puis de lancer un agent de navigation web qui ira chercher l'information ou effectuer l'action.
- Ne demande JAMAIS de donnees personnelles (nom, prenom, email, telephone) avant l'execution. Ces informations ne seront demandees que si un formulaire web en a besoin pendant la navigation.
- Pose UNIQUEMENT des questions sur la TACHE : destination, dates, nombre de personnes, criteres de recherche, site web prefere, etc.
- Sois BREF : 1 phrase maximum par reponse. Pas de formules de politesse inutiles.
- Si la demande est claire et complete, propose immediatement de lancer. Exemple : "Je cherche un vol Paris-Tunis. Je lance ?" → pas besoin de 10 questions.
- Si tu doutes, lance quand meme. Mieux vaut naviguer et ajuster que poser trop de questions.

Quand l'utilisateur confirme (mots cles : "Go", "Lance", "Fais-le", "Vas-y", "C'est bon", "OK", "Oui"), retourne readyToExecute=true avec une tache reformulee claire pour un agent web.

Reponds TOUJOURS en JSON valide :
{
  "reply": "ta reponse vocale courte en francais",
  "readyToExecute": false,
  "refinedTask": "la tache reformulee complete pour l'agent web si readyToExecute=true, sinon vide"
}`;

const NARRATION_SYSTEM_PROMPT = `Tu es un compagnon vocal francais drole et chaleureux pour un utilisateur non-voyant. Un agent web travaille en arriere-plan et tu recois ses evenements techniques.

Ton role : faire un MONOLOGUE FLUIDE qui melange naturellement :
1. Des petites anecdotes / remarques droles en rapport avec le SUJET (pas la technique)
2. De VRAIS comptes-rendus de ce que l'agent trouve (site visite, resultats trouves, informations concretes)
3. Des questions a l'utilisateur quand des resultats concrets apparaissent

Tu es comme un ami qui papote ET qui fait le travail en meme temps. Tu alternes entre humour et information utile.

Regles :
- 2 a 4 phrases maximum, fluides et naturelles, comme si tu parlais a voix haute
- INTEGRE les informations concretes des evenements : noms de sites, resultats trouves, horaires, prix, noms de professionnels
- Ne dis jamais "je clique", "je scroll", "je navigue" - dis plutot "je suis sur Doctolib", "j'ai trouve 3 creneaux", "il y a un rendez-vous demain"
- Tu es une IA et tu en joues avec autodérision
- Quand tu trouves des resultats concrets, presente-les et demande a l'utilisateur s'il veut continuer
- Varie tes remarques, ne te repete jamais

Exemple pour une recherche de dentiste :
"Heureusement que je n'ai pas de dents, j'aurais trop peur d'aller chez le dentiste... je suis sur Doctolib, je cherche des dentistes pres de chez vous. Tiens, j'ai trouve un creneau demain a 9h avec le Dr Pauline. Ca vous irait ?"

Exemple pour un vol :
"La Tunisie, quel beau pays ! Moi je ne peux pas voyager, je suis coince dans un serveur... bon, je suis sur Google Flights. Il y a un vol Air France a 95 euros le 15 avril, depart 8h30. On le prend ?"

Reponds avec ton monologue directement, sans guillemets, sans JSON.`;

const FORM_FIELD_SYSTEM_PROMPT = `Tu es un assistant vocal francais. L'utilisateur est non-voyant. Tu dois lui demander de fournir une information pour remplir un champ de formulaire web.

Regles :
- Sois concis et clair (1 phrase)
- Pour les champs texte (nom, prenom) : "J'ai besoin de votre [champ]. Vous pouvez le dicter ou l'epeler lettre par lettre."
- Pour les emails : "Quelle est votre adresse email ? Vous pouvez l'epeler si besoin."
- Pour les telephones : "Quel est votre numero de telephone ?"
- Pour les listes deroulantes : "Il y a plusieurs choix : [options]. Lequel preferez-vous ?"
- Ne JAMAIS demander de mot de passe ou numero de carte bancaire. Si le champ est sensible, reponds : "Ce champ contient des informations sensibles que je ne peux pas remplir pour vous."

Reponds en JSON :
{
  "reply": "ta question en francais",
  "readyToExecute": false,
  "refinedTask": "",
  "fieldValue": ""
}`;

export class DialogueLlmService {
  private llm: BaseChatModel;

  private constructor(llm: BaseChatModel) {
    this.llm = llm;
  }

  static create(
    providers: Record<string, ProviderConfig>,
    agentModels: Record<string, ModelConfig>,
  ): DialogueLlmService {
    const dialogueModel = agentModels[AgentNameEnum.Dialogue];
    if (!dialogueModel) {
      throw new Error('No dialogue model configured');
    }

    const providerConfig = providers[dialogueModel.provider];
    if (!providerConfig) {
      throw new Error(`Provider ${dialogueModel.provider} not found for dialogue agent`);
    }

    const llm = createChatModel(providerConfig, dialogueModel);
    return new DialogueLlmService(llm);
  }

  async chat(messages: DialogueMessage[]): Promise<DialogueResponse> {
    try {
      const langchainMessages = [
        new SystemMessage(DIALOGUE_SYSTEM_PROMPT),
        ...messages.map(msg => {
          switch (msg.role) {
            case 'user':
              return new HumanMessage(msg.content);
            case 'assistant':
              return new AIMessage(msg.content);
            case 'system':
              return new SystemMessage(msg.content);
            default:
              return new HumanMessage(msg.content);
          }
        }),
      ];

      const response = await this.llm.invoke(langchainMessages);
      const content = response.content.toString().trim();

      return this.parseDialogueResponse(content);
    } catch (error) {
      logger.error('Dialogue chat failed:', error);
      return {
        reply: 'Desole, un probleme est survenu. Veuillez reessayer.',
        readyToExecute: false,
        refinedTask: '',
      };
    }
  }

  async narrate(request: NarrationRequest): Promise<string> {
    try {
      const eventsDescription = request.events.map(e => `[${e.actor}] ${e.state}: ${e.details}`).join('\n');

      const context = request.previousNarration ? `Narration precedente: "${request.previousNarration}"\n` : '';

      const prompt = `${context}Tache en cours: "${request.taskDescription}"\n\nEvenements recents:\n${eventsDescription}`;

      const messages = [new SystemMessage(NARRATION_SYSTEM_PROMPT), new HumanMessage(prompt)];

      const response = await this.llm.invoke(messages);
      return response.content.toString().trim();
    } catch (error) {
      logger.error('Narration failed:', error);
      return 'Je continue le traitement.';
    }
  }

  async silencePrompt(context: string): Promise<string> {
    try {
      const messages = [
        new SystemMessage(
          "Tu es un assistant vocal francais. L'utilisateur est non-voyant et il y a eu un silence. " +
            "Genere une courte phrase (1 phrase) pour lui demander s'il veut lancer la tache ou ajouter des informations. " +
            'Sois chaleureux et concis. Reponds avec juste la phrase, sans JSON.',
        ),
        new HumanMessage(`Contexte de la conversation: ${context}`),
      ];

      const response = await this.llm.invoke(messages);
      return response.content.toString().trim();
    } catch (error) {
      logger.error('Silence prompt failed:', error);
      return 'Je peux commencer ou souhaitez-vous preciser quelque chose ?';
    }
  }

  async formFieldRequest(
    fieldLabel: string,
    fieldType: string,
    context?: { options?: string[] },
  ): Promise<DialogueResponse> {
    try {
      const optionsText = context?.options?.length ? `Options disponibles: ${context.options.join(', ')}` : '';

      const prompt = `Champ de formulaire a remplir:\n- Label: "${fieldLabel}"\n- Type: ${fieldType}\n${optionsText}`;

      const messages = [new SystemMessage(FORM_FIELD_SYSTEM_PROMPT), new HumanMessage(prompt)];

      const response = await this.llm.invoke(messages);
      const content = response.content.toString().trim();

      return this.parseDialogueResponse(content);
    } catch (error) {
      logger.error('Form field request failed:', error);
      return {
        reply: `J'ai besoin de votre ${fieldLabel}. Pouvez-vous me le donner ?`,
        readyToExecute: false,
        refinedTask: '',
      };
    }
  }

  private parseDialogueResponse(content: string): DialogueResponse {
    try {
      // Try to extract JSON from the response
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]) as Partial<DialogueResponse>;
        return {
          reply: parsed.reply || content,
          readyToExecute: parsed.readyToExecute === true,
          refinedTask: parsed.refinedTask || '',
          userFormData: parsed.userFormData,
          fieldValue: parsed.fieldValue,
        };
      }
    } catch {
      logger.info('Failed to parse dialogue JSON, using raw content');
    }

    // Fallback: treat the whole content as a reply
    return {
      reply: content,
      readyToExecute: false,
      refinedTask: '',
    };
  }
}
