import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A chat is created pristine (hidden from the chat list, reused as the next "new chat") and leaves
 * that state with its first answer. Chats answered by a non-chat model (image generation) while
 * the user had no default chat model never left it, so their images sat in the database with no
 * chat to open them from. Every chat that already holds an assistant message is answered.
 */
export class ChatPristineAnswered1790300000000 implements MigrationInterface {
  name = "ChatPristineAnswered1790300000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE \`chats\` SET \`isPristine\` = 0 WHERE \`isPristine\` <> 0 AND \`id\` IN (SELECT \`chatId\` FROM \`messages\` WHERE \`role\` = 'assistant')`,
    );
  }

  public async down(): Promise<void> {
    // data fix: the chats that were pristine before cannot be told apart afterwards
  }
}
